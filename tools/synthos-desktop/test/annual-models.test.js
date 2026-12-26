'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { createStatus } = require('../src/main/status');
const { createSettings } = require('../src/main/settings');
const { MODELS } = require('../src/main/policy');
const { billingError } = require('../src/main/billingErrors');

const id = 'claude-fixture';
const annual = { id, synthos_claude_benefit: { tier: 'annual' } };
function setup() {
  const account = { email: 'annual@example.test', loggedIn: true, plan: 'ultra' };
  const routes = [];
  const fixture = {
    data: [annual, annual, null, { id: 'claude-other' },
      { id: 'claude-monthly', synthos_claude_benefit: { tier: 'monthly' } },
      { ...annual, id: '../claude-fixture' }, { ...annual, id: 'claude-sneaky\n' },
      { ...annual, id: 'gpt-other' }, { ...annual, id: 'claude-' + 'x'.repeat(200) }],
    catalog: () => Response.json({ data: fixture.data })
  };
  const status = createStatus({ baseUrl: 'https://example.test',
    auth: { state: async () => ({ ...account }), getAccessToken: async () => 'fixture' },
    fetchImpl: async (url, options) => {
      routes.push(url.pathname);
      assert.equal(url.search, '');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      if (url.pathname === '/v1/models') return fixture.catalog();
      assert.equal(url.pathname, '/v1/desktop/status');
      if (account.denied) return new Response('', { status: 403 });
      return Response.json({ email: account.email, plan: account.plan, developer_enabled: true,
        balance_usd: 12.34, billing_mode: 'paygo', paygo_fallback: true, models: ['claude-forged'] });
    } });
  return { account, status, fixture, routes };
}

test('only annual catalogue entries are offered, cached across wallet refreshes, cleared on downgrade', async () => {
  const { status, account, routes, fixture } = setup();
  const state = await status.refresh();
  assert.deepEqual(state.models, [...MODELS, id]);
  assert.equal(state.balance_usd, undefined);
  await status.refresh({ force: true });
  assert.deepEqual(routes, ['/v1/desktop/status', '/v1/models', '/v1/desktop/status']);
  account.plan = 'plus';
  fixture.data = [];
  assert.deepEqual((await status.refresh()).models, MODELS);
  account.denied = true;
  assert.deepEqual((await status.refresh()).models, MODELS);
  assert.equal(status.state().developer_enabled, false);
});

test('the account entitlement is authoritative even when a different billing lane is active', async () => {
  const { status, account, fixture } = setup();
  account.plan = 'developer';
  assert.ok((await status.refresh()).models.includes(id));
  account.email = 'other@example.test';
  fixture.data = [];
  assert.deepEqual((await status.refresh()).models, MODELS);
  account.denied = true;
  await status.refresh();
  assert.deepEqual(status.state().models, MODELS);
});

test('a slow catalogue cannot repopulate another session after logout', async () => {
  const { status, fixture, account } = setup();
  let resolve, started;
  const pending = new Promise(r => { started = r; });
  fixture.catalog = () => new Promise(r => { resolve = r; started(); });
  const old = status.refresh();
  await Promise.race([pending, old]);
  assert.equal(typeof resolve, 'function');
  status.reset();
  account.email = 'other@example.test';
  fixture.catalog = () => Response.json({ data: [] });
  await status.refresh();
  resolve(Response.json({ data: [annual] }));
  await old;
  assert.deepEqual(status.state().models, MODELS);
  assert.equal(status.state().email, account.email);
});

test('rate limited catalogue preserves GPT and subscription privacy without retrying every turn', async () => {
  const { status, fixture, routes } = setup();
  fixture.catalog = () => new Response('', { status: 429 });
  await status.refresh();
  const state = await status.refresh({ force: true });
  assert.deepEqual(state.models, MODELS);
  assert.equal(state.connection, 'ok');
  assert.equal(state.balance_usd, undefined);
  assert.equal(routes.filter(r => r === '/v1/models').length, 1);
});

test('an entitlement denial expires cached models immediately and is a terminal Chinese error', async () => {
  const { status } = setup();
  await status.refresh();
  status.invalidateModels();
  assert.deepEqual(status.state().models, MODELS);
  for (const code of ['claude_plan_required', 'claude_model_not_found']) assert.match(billingError(code).message, /Claude/);
});

test('preferences enforce the live list, including after a restart and after revocation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let models = MODELS;
  const opts = { file: path.join(root, 'prefs.json'), getModels: () => models };
  const settings = createSettings(opts);
  assert.throws(() => settings.update({ model: id }));
  models = [...MODELS, id];
  assert.equal(settings.update({ model: id }).model, id);
  assert.equal(createSettings(opts).get().model, id);
  models = MODELS;
  assert.equal(settings.get().model, MODELS[0]);
  assert.throws(() => settings.update({ model: id }));
});
