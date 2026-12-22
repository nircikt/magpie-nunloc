import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { baseOf, keyOf, loginRecord, importCustom, storedAccount } from '../src/auth.mjs';
import { modelEntry, fallbackModels, createCatalog } from '../src/catalog.mjs';
import { NunLocPlugin } from '../index.mjs';
import { createDirectFetch, decodeBody } from '../src/transport.mjs';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
const base = 'https://api.nun.loc.cc/test-prefix/v1';
const auth = { type: 'api', key: 'fixture-key', metadata: { baseURL: base } };

test('base URL strictly bound to vendor, no credentials/query/other hosts', () => {
  assert.equal(baseOf(base + '/'), base);
  for (const s of ['', 'https://evil.test/p/v1', 'http://api.nun.loc.cc/p/v1', 'https://api.nun.loc.cc/v1', base + '?secret=x', 'https://u:p@api.nun.loc.cc/p/v1']) assert.throws(() => baseOf(s));
});
test('the plugin loader enforces a configured response limit', async () => {
  const plugin = await NunLocPlugin({}, { direct: false, maxBytes: 4, fetch: async () => Response.json({ data: [] }) });
  const loader = await plugin.auth.loader(async () => auth);
  const res = await loader.fetch(`${base}/models`);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error.code, 'upstream_too_large');
});
test('injected fetch always wins and the provider has no tool surface', async () => {
  let calls = 0;
  const plugin = await NunLocPlugin({}, { direct: true, fetch: async () => { calls++; return Response.json({ data: [] }); } });
  const loader = await plugin.auth.loader(async () => auth);
  assert.equal((await loader.fetch(`${base}/models`)).status, 200);
  assert.equal(calls, 1);
  assert.equal(plugin.auth.single, true);
  for (const key of ['tool', 'tools', 'server']) assert.equal(plugin[key], undefined);
});
test('missing credentials mark the static dynamic catalog as fallback', async () => {
  const catalog = createCatalog(async () => { throw new Error('must stay offline') });
  const models = await catalog(null);
  assert.deepEqual(Object.keys(models), ['Apex Atlas', 'Prime Sirius']);
  assert.equal(models[Symbol.for('magpie.fellBack')], true);
});
test('card action declaration is exposed through usage and dispatched by id', async () => {
  const plugin = await NunLocPlugin({ magpie: { cardActions: true } }, { direct: false, fetch: async () => { throw new Error('must stay offline') } });
  const usage = await plugin.auth.usage(async () => auth);
  assert.deepEqual(usage.actions, [{ id: 'console', label: '打开 NunLoc 控制台' }]);
  assert.deepEqual(await plugin.auth.action(async () => auth, {}, { id: 'console' }), { url: 'https://nun.loc.cc' });
  const plain = await NunLocPlugin({}, { direct: false, fetch: async () => { throw new Error('must stay offline') } });
  assert.equal((await plain.auth.usage(async () => auth)).actions, undefined);
});
test('login credentials top level and cookie metadata', () => {
  const r = loginRecord({ baseURL: base, key: 'Bearer fixture-key', cookie: 'session=fixture' });
  assert.equal(r.type, 'success'); assert.equal(r.key, 'fixture-key');
  assert.equal(r.metadata.cookieHeader, 'session=fixture'); assert.equal(r.auth, undefined);
  assert.throws(() => loginRecord({ baseURL: base, key: '' }));
  assert.throws(() => loginRecord({ baseURL: base, key: 'abc\nInjected: x' }));
  assert.equal(keyOf({ access: ' old ' }), 'old');
});
test('static and dynamic field spellings preserve capabilities without invented limits', () => {
  const s = fallbackModels(base)['Apex Atlas'];
  const d = fallbackModels(base, true)['Apex Atlas'];
  assert.equal(s.tool_call, true); assert.equal(d.toolcall, true);
  assert.equal(s.capabilities.input.image, true); assert.equal(s.capabilities.input.audio, false);
  assert.equal(s.limit, undefined); assert.equal(s.cost, undefined); assert.equal(s.free, undefined);
});
test('catalog rejects poison ids and respects explicit modalities', () => {
  for (const v of [null, {}, [], { id: '__proto__' }]) assert.equal(modelEntry(v), null);
  const m = modelEntry({ id: 'new', modalities: { input: ['text'], output: ['audio'] }, supports_vision: true });
  assert.equal(m.capabilities.input.image, false); assert.equal(m.capabilities.output.text, false);
});
test('local custom import is read-only and targeted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunloc-test-'));
  try {
    const text = JSON.stringify({ providers: [{ id: 'apex-atlas', chat: base, key: 'fixture' }] });
    await writeFile(join(dir, 'providers.json'), text);
    const r = await importCustom(dir); assert.equal(r.key, 'fixture'); assert.equal(r.metadata.baseURL, base);
    await writeFile(join(dir, 'plugin-auth.json'), JSON.stringify({ nunloc: auth, other: { key: 'unrelated' } }));
    assert.equal((await storedAccount(dir)).key, auth.key);
    await assert.rejects(storedAccount(dir, 'other'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('catalog cache single flight and returned objects isolated', async () => {
  let count = 0;
  const catalog = createCatalog(async () => { count++; return Response.json({ data: [{ id: 'Apex Atlas', supports_function_calling: true }] }); });
  const [a, b] = await Promise.all([catalog(auth), catalog(auth)]);
  assert.equal(count, 1); a['Apex Atlas'].name = 'changed'; assert.notEqual(b['Apex Atlas'].name, 'changed');
  await catalog(auth); assert.equal(count, 1);
});
test('catalog failure short-caches fallback', async () => {
  let count = 0;
  const catalog = createCatalog(async () => { count++; return new Response('', { status: 302, headers: { location: 'https://www.google.com/' } }); });
  const a = await catalog(auth); await catalog(auth);
  assert.equal(count, 1); assert.equal(a[Symbol.for('magpie.fellBack')], true);
});
test('captured vendor payload maps to the declared capabilities', async () => {
  const captured = JSON.parse(await readFile(new URL('./fixtures/models.captured.json', import.meta.url), 'utf8'));
  const catalog = createCatalog(async () => new Response(JSON.stringify(captured), { status: 200, headers: { 'content-type': 'application/json' } }));
  const models = await catalog(auth);
  assert.deepEqual(Object.keys(models), ['Apex Atlas']);
  const m = models['Apex Atlas'];
  assert.equal(m.name, 'Apex Atlas');
  assert.equal(m.toolcall, true);
  assert.equal(m.reasoning, true);
  assert.equal(m.capabilities.input.text, true);
  assert.equal(m.capabilities.input.image, true);
  assert.equal(m.capabilities.input.audio, false);
  assert.equal(m.capabilities.output.text, true);
  assert.equal(m.limit, undefined);
  assert.equal(m.cost, undefined);
  const health = JSON.parse(await readFile(new URL('./fixtures/health.captured.json', import.meta.url), 'utf8'));
  assert.equal(health.ok, true);
  assert.equal(health.version, '2.0.0');
});
test('compressed vendor bodies are decoded and their frame headers dropped', async () => {
  const gz = gzipSync(Buffer.from('{"data":[]}'));
  const { stream, drop } = decodeBody(Readable.from([gz]), { 'content-encoding': 'gzip', 'content-length': String(gz.length) });
  assert.deepEqual(drop, ['content-encoding', 'content-length']);
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString('utf8'), '{"data":[]}');
  const plain = decodeBody(Readable.from([Buffer.from('x')]), { 'content-encoding': 'identity' });
  assert.deepEqual(plain.drop, []);
});
test('transport refuses plain http and honours pre-aborted signals', async () => {
  const direct = createDirectFetch({ timeoutMs: 1000 });
  await assert.rejects(() => direct('http://api.nun.loc.cc/x/v1/models'), /only https/);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(() => direct('https://api.nun.loc.cc/x/v1/models', { signal: ac.signal }), /abort/i);
});
test('factory registers models before sign-in and loader guards missing credentials', async () => {
  const p = await NunLocPlugin(null, { fetch: async () => { throw Error('unexpected upstream'); } });
  const cfg = {}; await p.config(cfg); assert.equal(cfg.provider.nunloc.models['Apex Atlas'].tool_call, true);
  const loader = await p.auth.loader(async () => null); assert.equal((await loader.fetch(base)).status, 401);
   assert.equal(p.tool, undefined); assert.equal(p.tools, undefined); assert.equal(p.auth.single, true); assert.equal(p.provider.id, 'nunloc');
  const r = await p.auth.methods[0].authorize({ baseURL: base, key: 'fixture' }); assert.equal(r.type, 'success');
});

test('contextLimit is opt-in and never overrides vendor-declared context', () => {
  const fallback = fallbackModels(base, false, { contextLimit: 200000 })['Apex Atlas'];
  assert.equal(fallback.limit.context, 200000);
  assert.equal(fallbackModels(base)['Apex Atlas'].limit, undefined);
  const vendor = modelEntry({ id: 'vendor', context_length: 12345 }, base, false, { contextLimit: 200000 });
  assert.equal(vendor.limit.context, 12345);
});
test('catalog refresh bypasses success and failure caches', async () => {
  let count = 0;
  const catalog = createCatalog(async () => { count++; return Response.json({ data: [{ id: 'Apex Atlas' }] }); });
  await catalog(auth); await catalog(auth); assert.equal(count, 1);
  await catalog(auth, { refresh: true }); assert.equal(count, 2);
  let fails = 0;
  const broken = createCatalog(async () => { fails++; return new Response('', { status: 302, headers: { location: 'https://www.google.com/' } }); });
  await broken(auth); await broken(auth); assert.equal(fails, 1);
  await broken(auth, { refresh: true }); assert.equal(fails, 2);
});
test('provider.models forwards refresh to the catalog', async () => {
  let count = 0;
  const plugin = await NunLocPlugin({}, { fetch: async () => { count++; return Response.json({ data: [{ id: 'Apex Atlas' }] }); } });
  const liveAuth = { key: 'fixture-key', metadata: { baseURL: base } };
  await plugin.provider.models({}, { auth: liveAuth });
  await plugin.provider.models({}, { auth: liveAuth });
  assert.equal(count, 1);
  await plugin.provider.models({}, { auth: liveAuth, refresh: true });
  assert.equal(count, 2);
});
test('cookie-only auth method merges the stored key and base URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nunloc-cookie-'));
  try {
    await writeFile(join(dir, 'plugin-auth.json'), JSON.stringify({ nunloc: { type: 'api', key: 'fixture-key', metadata: { baseURL: base, cookieHeader: 'sid=old' } } }));
    const plugin = await NunLocPlugin({ directory: dir }, { fetch: async () => { throw new Error('offline'); } });
    const method = plugin.auth.methods.find(m => m.label === '只更新面板 Cookie');
    assert.ok(method);
    const cookieValue = 'zpanel_session=' + 'fixture'; const result = await method.authorize({ cookie: 'Cookie: ' + cookieValue });
    assert.equal(result.type, 'success');
    assert.equal(result.key, 'fixture-key');
    assert.equal(result.metadata.baseURL, base);
    assert.equal(result.metadata.cookieHeader, cookieValue);
    const empty = await method.authorize({ cookie: '   ' });
    assert.equal(empty.type, 'failed');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('usage preserves the panel plan/user/windows after decoration', async () => {
  const plugin = await NunLocPlugin({}, {
    fetch: async (url) => {
      assert.match(String(url), /\/api\/me$/);
      return Response.json({ user: { name: 'tester' }, balance: { value: 5 }, used: { value: 1 }, requests: { total: 2 } });
    },
  });
  const liveAuth = { key: 'fixture-key', metadata: { baseURL: base, cookieHeader: 'sid=fixture' } };
  const usage = await plugin.auth.usage(async () => liveAuth);
  assert.equal(usage.plan, 'NunLoc');
  assert.equal(usage.user, 'tester');
  assert.equal(usage.windows[0].name, '余额');
  assert.equal(usage.windows[0].balance, 5);
});
