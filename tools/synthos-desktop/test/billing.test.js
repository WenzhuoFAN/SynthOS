'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createStatus } = require('../src/main/status');

for (const [platform, paths] of [['darwin', path.posix], ['win32', path.win32]]) {
  test(platform + ' displays the funding source and truncates only once at cents', () => {
    const ui = path.join(__dirname, '..', 'src', 'ui');
    const html = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
    assert.match(html, /<script src="billing.js" defer><\/script>[\s\S]*<script src="app.js" defer>/);
    const context = { navigator: { platform } };
    vm.runInNewContext(fs.readFileSync(path.join(ui, 'billing.js'), 'utf8'), context,
      { filename: paths.join('resources', 'app.asar', 'src', 'ui', 'billing.js') });
    const { formatPlanLine, formatUsd } = context;
    for (const [raw, expected] of [[0, '$0.00'], [0.00001, '$0.00'], [0.03499, '$0.03'], [0.035, '$0.03'],
      [0.039999, '$0.03'], [0.29, '$0.29'], [1.99999999, '$1.99'], [12.01, '$12.01'], [NaN, null], [null, null]]) {
      assert.equal(formatUsd(raw), expected, String(raw));
    }
    const wallet = { billing_mode: 'paygo', wallet_balance_usd: 0.03499, balance_usd: 0.03499 };
    const fallback = { ...wallet, plan: 'plus', paygo_fallback: true };
    assert.equal(formatPlanLine(fallback), 'Plus · 剩余 0%（按量）');
    assert.equal(formatPlanLine({ ...wallet, plan: 'paygo' }), '按量 · 余额 $0.03');
    const sub = { ...wallet, billing_mode: 'subscription', plan: 'plus', balance_usd: 0.55 };
    for (const [plan, label] of [['plus','Plus'], ['mini','Mini'], ['pro','Pro'], ['ultra','Ultra'], ['subscription','订阅']]) {
      assert.equal(formatPlanLine({ ...sub, plan, remaining_percent: 55 }), label + ' · 剩余 55%');
      assert.equal(formatPlanLine({ ...sub, plan, remaining_percent: 0 }), label + ' · 剩余 0%');
      assert.equal(formatPlanLine({ ...sub, plan, remaining_percent: 0, under_one_percent: true }), label + ' · 剩余 <1%');
      for (const invalid of [null, undefined, 101, -1, '55', 12.34, NaN]) {
        assert.equal(formatPlanLine({ ...sub, plan, remaining_percent: invalid }), label);
      }
    }
    assert.equal(formatPlanLine({ ...sub, plan: 'paygo' }), '订阅');
    assert.equal(formatPlanLine({ ...wallet, plan: 'plus' }), 'Plus');
    assert.equal(formatPlanLine({ balance_usd: 0.55 }), '—');
    assert.equal(formatPlanLine({ ...wallet, billing_mode: 'developer', plan: 'developer' }), '开发者 · 余额 $0.03');
  });
}

for (const staleStatus of [200, 401]) {
  test('turn refresh supersedes an older status ' + staleStatus + ' without stale updates or logout', async () => {
    let calls = 0, logouts = 0;
    let release, started;
    const inflight = new Promise(resolve => { started = resolve; });
    const status = createStatus({
      baseUrl: 'https://example.test',
      auth: { state: async () => ({ loggedIn: true }), getAccessToken: async () => 'fixture',
        logout: async () => { logouts++; } },
      fetchImpl: async url => {
        assert.equal(url.pathname, '/v1/desktop/status');
        if (++calls === 1) return new Promise(resolve => { release = resolve; started(); });
        return Response.json({ plan: 'paygo', billing_mode: 'paygo', balance_usd: 0.034922 });
      }
    });
    const old = status.refresh();
    await inflight;
    assert.equal(status.refresh(), old);
    const fresh = status.refresh({ force: true });
    assert.notEqual(fresh, old);
    await fresh;
    release(Response.json({ plan: 'plus', billing_mode: 'subscription', balance_usd: 5 }, { status: staleStatus }));
    await old;
    assert.equal(status.state().balance_usd, 0.034922);
    assert.equal(status.state().billing_mode, 'paygo');
    assert.equal(logouts, 0);
    assert.equal(calls, 2);
  });
}

test('old responses cannot leak subscription amounts into IPC or client state', async () => {
  for (const mode of ['subscription', 'paygo']) {
    const events = [];
    const status = createStatus({
      baseUrl: 'https://example.test',
      auth: { state: async () => ({ loggedIn: true }), getAccessToken: async () => 'fixture' },
      onChange: state => events.push(state),
      fetchImpl: async () => Response.json({
        plan: 'plus', billing_mode: mode, paygo_fallback: mode === 'paygo', remaining_percent: 55,
        wallet_balance_usd: 12.34, balance_usd: 0.55, subscription_remaining_usd: 0.55,
        windows: [{ limit_usd: 15, used_usd: 14.45 }]
      })
    });
    await status.refresh();
    assert.equal(status.state().remaining_percent, 55);
    assert.doesNotMatch(JSON.stringify([status.state(), ...events]), /usd|0\.55|12\.34|14\.45/i);
  }
});
