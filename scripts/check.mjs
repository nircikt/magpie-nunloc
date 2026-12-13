import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.equal(pkg.magpie.name, 'NunLoc');
assert.equal(pkg.magpie.providers.nunloc.id, 'nunloc');
assert.equal(pkg.main, pkg.exports);
assert.match(pkg.magpie.icon, /^data:image\/svg\+xml,/);
const mod = await import('../index.mjs');
assert.deepEqual(Object.keys(mod), ['NunLocPlugin']);
const plugin = await mod.NunLocPlugin({}, { fetch: async () => { throw Error('check must stay offline'); } });
const cfg = {}; await plugin.config(cfg);
assert.equal(cfg.provider.nunloc.models['Apex Atlas'].tool_call, true);
assert.equal(plugin.auth.provider, plugin.provider.id);
assert.equal(plugin.auth.maxConcurrency, 1);
for (const [name, tool] of Object.entries(plugin.tool)) {
  assert.match(name, /^[A-Za-z0-9_-]{1,48}$/);
  assert.equal(tool.args.type, 'object');
  assert.equal(tool.args.additionalProperties, false);
  assert.equal(typeof tool.execute, 'function');
}
async function scan(dir) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (['.git','node_modules'].includes(item.name)) continue;
    const path = join(dir, item.name);
    if (item.isDirectory()) { await scan(path); continue; }
    if (!/\.(mjs|json|md|yml)$/.test(item.name)) continue;
    const text = await readFile(path, 'utf8');
    assert.ok(!text.includes(String.fromCharCode(65533)), `replacement char: ${path}`);
    assert.ok(!/[A-Z]:\\(?:Users|DSH)/i.test(text), `local absolute path: ${path}`);
    assert.ok(!/om-[a-f0-9]{24,}/i.test(text), `possible credential: ${path}`);
    const endpoints = text.matchAll(/api\.nun\.loc\.cc\/([a-f0-9]{16})\/v1/gi);
    for (const [, prefix] of endpoints) {
      assert.ok(item.name.endsWith('.test.mjs') && prefix === 'abcdef0123456789', `private endpoint: ${path}`);
    }
  }
}
await scan(root);
console.log(`PASS manifest, single export, provider capabilities, ${Object.keys(plugin.tool).length} tool schemas, source hygiene`);
