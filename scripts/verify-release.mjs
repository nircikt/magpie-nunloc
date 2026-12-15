#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const root = resolve(process.argv[2] || '.');
const tag = process.argv[3] || 'v0.2.0';
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 90000 }).trim();
const git = (...args) => run('git', args);
let failures = 0;
const check = (yes, label) => { console.log(`${yes ? 'PASS' : 'FAIL'} ${label}`); if (!yes) failures++; };
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const head = git('rev-parse', 'HEAD');
const slug = git('remote', 'get-url', 'origin').match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1];
try {
  check(git('status', '--porcelain') === '', '1 working tree clean');
  check(git('rev-parse', `${tag}^{}`) === head && git('cat-file', '-t', tag) === 'tag', '2 annotated tag points at HEAD');
  check(pkg.version === tag.replace(/^v/, ''), '3 package version agrees');
  const release = JSON.parse(run('gh', ['api', `repos/${slug}/releases/tags/${tag}`]));
  check(release.draft === false && release.tag_name === tag, '4 GitHub Release is published');
  const ref = JSON.parse(run('gh', ['api', `repos/${slug}/git/ref/tags/${tag}`]));
  const target = ref.object.type === 'tag' ? JSON.parse(run('gh', ['api', `repos/${slug}/git/tags/${ref.object.sha}`])).object.sha : ref.object.sha;
  check(target === head, '5 remote tag commit agrees');
  const list = run('magpie', ['plugin', 'list']);
  const line = list.split(/\r?\n/).find(x => x.includes(`github:${slug}#${head}`));
  check(!!line && /\bon\s*$/.test(line), '6 exact GitHub SHA registered and on');
  const installedRoot = join(process.env.USERPROFILE || process.env.HOME, '.config', 'magpie', 'plugins', 'node_modules', pkg.name);
  const installed = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8'));
  check(installed.version === pkg.version && readFileSync(join(installedRoot, 'index.mjs'), 'utf8') === readFileSync(join(root, 'index.mjs'), 'utf8'), '7 installed version and entry agree');
  const mod = await import(new URL(`file:///${installedRoot.replaceAll('\\', '/')}/index.mjs`));
  const plugin = await mod.NunLocPlugin({}, { fetch: async () => { throw Error('offline assertion'); } });
  check(plugin.auth.single === true && !('tool' in plugin) && !('tools' in plugin), 'single account and zero tools in installed runtime');
  console.log('NOTE provider chat requires the user account to be signed in; installation gates do not prove upstream availability.');
} catch (error) { failures++; console.log(`FAIL ${String(error.message).split('\n')[0]}`); }
console.log(`RESULT: ${failures} fail`);
process.exitCode = failures ? 1 : 0;
