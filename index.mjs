import { NAME, PROVIDER, SDK, SITE, UNCONFIGURED, credentials, loginRecord, importCustom, storedAccount, configDirectory } from './src/auth.mjs';
import { createCatalog, fallbackModels } from './src/catalog.mjs';
import { createRelay } from './src/relay.mjs';
import { createPanel } from './src/panel.mjs';
import { createDirectFetch, createResilientFetch } from './src/transport.mjs';
import { withStatus } from './src/status.mjs';

export const NunLocPlugin = async (input = {}, options = {}) => {
  input ??= {}; options ??= {};
  const hostFetch = typeof options.fetch === 'function' ? options.fetch : globalThis.fetch;
  const baseTimeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 120000;
  const directTimeout = Number.isFinite(options.directTimeoutMs) && options.directTimeoutMs > 0
    ? options.directTimeoutMs
    : Math.max(baseTimeout, 120000);
  const directFetch = createDirectFetch({ timeoutMs: directTimeout });
  // Injected fetch always wins; otherwise keep the host proxy and fall back to direct only
  // when the proxy itself is unreachable (the direct hop is verified by /health).
  const fetchImpl = typeof options.fetch === 'function'
    ? hostFetch
    : options.direct === true
      ? directFetch
      : createResilientFetch({ hostFetch, directFetch, allowDirect: options.direct !== false });
  const state = { cooldowns: new Map(), lastError: null, lastSuccessAt: 0, lastRequest: null };
  const directory = configDirectory(input);
  const catalog = createCatalog(fetchImpl, options);
  const panel = createPanel({ fetchImpl });
  const actions = input.magpie?.cardActions === true ? [{ id: 'console', label: '打开 NunLoc 控制台' }] : [];
  return {
    config: async cfg => {
      if (!cfg || typeof cfg !== 'object') return;
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= { name: NAME, npm: SDK, api: UNCONFIGURED, models: fallbackModels(UNCONFIGURED, false, options), searches: false };
    },
    auth: {
      provider: PROVIDER,
      single: true,
      maxConcurrency: 1,
      methods: [
        {
          type: 'api', label: 'API Key + 控制台连接地址',
          prompts: [
            { type: 'text', key: 'baseURL', message: '连接地址（含路径前缀和 /v1）', placeholder: 'https://api.nun.loc.cc/<前缀>/v1' },
            { type: 'password', key: 'key', message: 'NunLoc API Key', placeholder: 'om-…' },
            { type: 'password', key: 'cookie', message: '面板 Cookie（可留空；用于余额查询，不影响聊天）', placeholder: 'zpanel_session=…' },
          ],
          async authorize(values) {
            try { return loginRecord(values); }
            catch (e) { return { type: 'failed', error: e.message }; }
          },
        },
        {
          type: 'api', label: '只更新面板 Cookie',
          prompts: [
            { type: 'password', key: 'cookie', message: '新的面板 Cookie（含 zpanel_session=；在 nun.loc.cc 登录后复制）', placeholder: 'zpanel_session=…' },
          ],
          async authorize(values) {
            try {
              if (!values?.cookie || !String(values.cookie).trim()) throw new Error('Cookie 不能为空');
              const stored = await storedAccount(directory);
              const baseURL = stored?.metadata?.baseURL;
              if (!baseURL || !stored?.key) throw new Error('请先用「API Key + 控制台连接地址」登录');
              return loginRecord({ baseURL, key: stored.key, cookie: values.cookie });
            } catch (e) { return { type: 'failed', error: e.message }; }
          },
        },
        {
          type: 'oauth', label: '导入本机 Apex Atlas 自定义配置',
          async authorize() {
            return { url: SITE, method: 'auto', instructions: '仅读取本机 apex-atlas 自定义配置，保留原配置；无需网页授权。', callback: async () => {
              try { return await importCustom(directory); }
              catch (e) { return { type: 'failed', error: e.message }; }
            } };
          },
        },
      ],
      async loader(getAuth) {
        let c;
        try { c = credentials(await getAuth(), options); }
        catch {
          return { baseURL: UNCONFIGURED, fetch: async () => Response.json({ error: { code: 'sign_in_required', message: '请配置 NunLoc API Key 与连接地址' } }, { status: 401, headers: { 'x-magpie-sign-in': 'kept' } }) };
        }
        return {
          baseURL: c.baseURL,
          apiKey: c.key,
          fetch: createRelay({
            fetchImpl,
            ...c,
            timeoutMs: options.timeoutMs,
            idleMs: options.idleMs,
            maxBytes: options.maxBytes,
            cooldownMs: options.cooldownMs,
            state,
          }),
        };
      },
      async usage(getAuth, provider, context = {}) {
        try {
          const result = await panel.usage(await getAuth(), context ?? {});
          const decorated = withStatus(state, result);
          return actions.length ? { ...decorated, actions } : decorated;
        } catch {
          return { ...withStatus(state, { plan: NAME, windows: [], signIn: 'kept', error: '面板用量暂未读取；API Key 保持不变' }), ...(actions.length ? { actions } : {}) };
        }
      },
      ...(actions.length ? {
        async action(getAuth, provider, { id } = {}) {
          if (id === 'console') return { url: SITE };
          return { message: '未知动作' };
        },
      } : {}),
    },
    provider: { id: PROVIDER, async models(provider, ctx = {}) { return catalog(ctx?.auth, { refresh: ctx?.refresh === true || ctx?.asked === true }); } },
  };
};
