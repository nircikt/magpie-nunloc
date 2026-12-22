import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const PROVIDER = 'nunloc';
export const NAME = 'NunLoc';
export const SITE = 'https://nun.loc.cc';
export const SDK = '@ai-sdk/openai-compatible';
export const UNCONFIGURED = 'https://api.nun.loc.cc/unconfigured/v1';

export function baseOf(value) {
  const u = new URL(String(value ?? '').trim());
  if (u.protocol !== 'https:' || u.hostname !== 'api.nun.loc.cc' || u.port || u.username || u.password || u.search || u.hash || !/^\/[a-zA-Z0-9_-]+\/v1\/?$/.test(u.pathname)) {
    throw new Error('base_url_invalid: 使用控制台提供的 https://api.nun.loc.cc/<前缀>/v1 地址');
  }
  return u.href.replace(/\/$/, '');
}
export function keyOf(auth) {
  const key = auth?.key ?? auth?.access;
  return typeof key === 'string' ? key.trim().replace(/^Bearer\s+/i, '') : '';
}
export function credentials(auth, options = {}) {
  const key = keyOf(auth);
  if (!key || /[\r\n]/.test(key)) throw new Error('sign_in_required: 请先配置 NunLoc API Key');
  return { key, baseURL: baseOf(auth?.metadata?.baseURL ?? options?.baseURL) };
}
export function loginRecord(inputs) {
  const baseURL = baseOf(inputs?.baseURL);
  const key = keyOf({ key: inputs?.key });
  if (!key || /[\r\n]/.test(key)) throw new Error('key_invalid: API Key 为空或格式有误');
  const rawCookie = typeof inputs?.cookie === 'string' ? inputs.cookie.trim().replace(/^cookie:\s*/i, '').trim() : '';
  if (/[\r\n]/.test(rawCookie)) throw new Error('cookie_invalid: Cookie 应为单行');
  const cookieHeader = rawCookie;
  return { type: 'success', key, metadata: { baseURL, ...(cookieHeader ? { cookieHeader } : {}) } };
}
export function configDirectory(input = {}) {
  // Magpie passes its directory; no credentials are placed in the package.
  return input.directory || join(homedir(), '.config', 'magpie');
}
export async function importCustom(directory) {
  const config = JSON.parse(await readFile(join(directory, 'providers.json'), 'utf8'));
  const matches = (Array.isArray(config.providers) ? config.providers : []).filter(p => {
    try { return p.id === 'apex-atlas' && keyOf(p) && baseOf(p.chat); } catch { return false; }
  });
  if (matches.length !== 1) throw new Error('custom_provider_missing: 未找到唯一的 apex-atlas 自定义配置，请选择手动登录');
  return loginRecord({ baseURL: matches[0].chat, key: matches[0].key });
}
export async function storedAccount(directory, account) {
  const pool = JSON.parse(await readFile(join(directory, 'plugin-auth.json'), 'utf8'));
  const entries = Object.entries(pool).filter(([id]) => id === PROVIDER || id.startsWith(`${PROVIDER}#`));
  if (account) {
    const found = entries.find(([id]) => id === account);
    if (!found) throw new Error('account_not_found: 请选择 NunLoc 账号');
    return found[1];
  }
  if (entries.length !== 1) throw new Error('account_required: 请指定唯一的 NunLoc 账号 id');
  return entries[0][1];
}
