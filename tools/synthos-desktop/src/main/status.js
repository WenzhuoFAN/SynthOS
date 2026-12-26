'use strict';

const { MODELS } = require('./policy');
const { catalogueModels } = require('./models');

// The renderer should never receive subscription amounts, even from an older
// gateway. A subscription temporarily using a wallet remains a subscription.
function displayStatus(data) {
  const { email, plan, developer_enabled, billing_mode, paygo_fallback, rpm_limit, concurrency } = data;
  const status = { email, plan, developer_enabled, billing_mode, paygo_fallback, rpm_limit, concurrency };
  if (['paygo', 'developer'].includes(plan) && plan === billing_mode && !paygo_fallback) {
    status.balance_usd = data.balance_usd;
    status.wallet_balance_usd = data.wallet_balance_usd;
  } else if (Number.isInteger(data.remaining_percent) && data.remaining_percent >= 0 && data.remaining_percent <= 100) {
    status.remaining_percent = data.remaining_percent;
    if (data.under_one_percent === true && data.remaining_percent === 0) status.under_one_percent = true;
  }
  return status;
}

function createStatus({ baseUrl, auth, fetchImpl = fetch, onChange = () => {} }) {
  const initial = () => ({ models: [...MODELS], email: null, developer_enabled: false, balance_usd: null,
    rpm_limit: null, concurrency: null, connection: 'unknown' });
  let current = initial();
  let pending;
  let catalogue;
  let timer;
  let generation = 0;
  const set = value => { current = value; onChange(current); return current; };
  function invalidateModels() {
    catalogue = null;
    set({ ...current, models: [...MODELS] });
  }

  // GET /models consumes a desktop slot and RPM. Share in-flight reads, including
  // across forced post-turn balance refreshes, and don't retry a failed poll in a loop.
  async function loadModels(data, token, email, epoch) {
    if (!data.developer_enabled || !email || email !== data.email) {
      catalogue = null;
      return;
    }
    if (!catalogue || catalogue.email !== email || catalogue.plan !== data.plan || catalogue.expires <= Date.now()) {
      const entry = { email, plan: data.plan, expires: Infinity };
      catalogue = entry;
      entry.request = (async () => {
        try {
          const response = await fetchImpl(new URL('/v1/models', baseUrl), {
            headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(8000)
          });
          if (!response.ok) throw new Error('模型目录暂不可用');
          const models = catalogueModels(await response.json());
          entry.expires = Date.now() + (data.plan === 'ultra' && models.length === MODELS.length ? 60000 : 600000);
          return models;
        } catch {
          entry.expires = Date.now() + 60000;
          entry.unavailable = true;
          return [...MODELS];
        }
      })();
    }
    const entry = catalogue;
    const models = await entry.request;
    if (generation === epoch && catalogue === entry) {
      entry.models = models;
      if (models !== current.models || entry.unavailable) set({ ...current, models, catalogueUnavailable: !!entry.unavailable });
    }
  }

  function refresh({ force = false } = {}) {
    if (pending && !force) return pending;
    // The previous poll may predate settlement. Ignore even a late 401 from it.
    const epoch = ++generation;
    const requestPromise = (async () => {
      const authState = await auth.state();
      if (epoch !== generation) return current;
      if (!authState.loggedIn) { catalogue = null; return set(initial()); }
      if (current.email && current.email !== authState.email) { catalogue = null; set(initial()); }
      try {
        let token = await auth.getAccessToken({});
        if (epoch !== generation) return current;
        const request = () => fetchImpl(new URL('/v1/desktop/status', baseUrl), {
          headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000)
        });
        let res = await request();
        if (epoch !== generation) return current;
        if (res.status === 401) {
          token = await auth.getAccessToken({ forceRefresh: true, previousToken: token });
          if (epoch !== generation) return current;
          res = await request();
          if (epoch !== generation) return current;
        }
        if (res.status === 401) {
          await auth.logout();
          return current;
        }
        if (res.status === 403 && epoch === generation) {
          catalogue = null;
          return set({ ...initial(), email: authState.email, connection: 'error',
            lastError: '账号尚未开通开发者 API' });
        }
        if (!res.ok) throw new Error('无法获取账号状态');
        const data = displayStatus(await res.json());
        if (epoch !== generation) return current;
        const same = data.developer_enabled && data.email === authState.email && catalogue &&
          catalogue.email === authState.email && catalogue.plan === data.plan;
        // Publish settled usage immediately, independent of catalogue latency.
        set({ ...data, models: (same && catalogue.models) || [...MODELS], connection: 'ok' });
        await loadModels(data, token, authState.email, epoch);
      } catch (error) {
        if (epoch === generation) return set({ ...current, email: authState.email, connection: 'error', lastError: error.message });
      }
      return current;
    })().finally(() => { if (pending === requestPromise) pending = null; });
    pending = requestPromise;
    return pending;
  }
  function reset() { generation++; pending = null; catalogue = null; set(initial()); }
  function start() {
    if (!timer) timer = setInterval(() => { void refresh().catch(() => {}); }, 60000);
    return refresh();
  }
  function stop() { clearInterval(timer); timer = null; reset(); }
  return { state: () => current, refresh, start, stop, reset, invalidateModels };
}

module.exports = { createStatus };
