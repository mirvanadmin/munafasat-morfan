import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import pg from 'pg';
import { createApp, initializeDatabase } from '../server.js';

const connectionString = process.env.TEST_DATABASE_URL;

test('PostgreSQL schema initializes without shared customer defaults or demo records', { skip: !connectionString }, async t => {
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());

  await initializeDatabase(pool);

  const defaults = await pool.query(
    "select table_name, column_default from information_schema.columns where table_schema='public' and column_name='user_id' and table_name = any($1::text[])",
    [['saved_searches', 'alert_rules', 'notifications', 'subscriptions', 'service_requests']]
  );
  assert.equal(defaults.rows.length, 5);
  for (const column of defaults.rows) assert.equal(column.column_default, null, column.table_name);

  const demoCount = await pool.query("select count(*)::int as count from tenders where source='demo'");
  assert.equal(demoCount.rows[0].count, 0);

  await assert.rejects(
    pool.query("insert into saved_searches(name) values('must have owner')"),
    error => error.code === '23502'
  );
});

test('real PostgreSQL-backed tender query works and customer data routes remain closed', { skip: !connectionString }, async t => {
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());
  await initializeDatabase(pool);
  await pool.query(
    "insert into tenders(id,title,source) values('INTEGRATION-1','Integration test tender','test') on conflict(id) do nothing"
  );

  const server = createServer(createApp({ pool, env: {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const response = await fetch(base + '/api/tenders?q=Integration');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(body.items.some(item => item.id === 'INTEGRATION-1'));

  const customerData = await fetch(base + '/api/alerts');
  assert.equal(customerData.status, 503);
});

test('Better Auth creates independent customer sessions backed by PostgreSQL', { skip: !connectionString }, async t => {
  const { createCustomerAuth } = await import('../customer-auth.js');
  const pool = new pg.Pool({ connectionString });
  t.after(() => pool.end());

  let app = (req, res) => res.status(503).end();
  const server = createServer((req, res) => app(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const env = {
    NODE_ENV: 'test',
    BETTER_AUTH_SECRET: 'test-only-secret-with-at-least-thirty-two-characters',
    BETTER_AUTH_URL: base
  };
  const auth = createCustomerAuth({ pool, env });
  await initializeDatabase(pool, auth);
  app = createApp({ pool, auth, env });

  async function register(email) {
    const response = await fetch(base + '/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ name: email, email, password: 'Test-password-2026!' })
    });
    assert.equal(response.status, 200, await response.text());
    const setCookies = response.headers.getSetCookie();
    assert.ok(setCookies.length > 0, 'Better Auth should set a session cookie');
    return setCookies.map(value => value.split(';')[0]).join('; ');
  }

  const stamp = Date.now();
  const cookieA = await register(`customer-a-${stamp}@example.test`);
  const cookieB = await register(`customer-b-${stamp}@example.test`);

  const responseA = await fetch(base + '/api/customer/me', { headers: { cookie: cookieA } });
  const responseB = await fetch(base + '/api/customer/me', { headers: { cookie: cookieB } });
  assert.equal(responseA.status, 200);
  assert.equal(responseB.status, 200);
  const customerA = await responseA.json();
  const customerB = await responseB.json();
  assert.ok(customerA.id);
  assert.ok(customerB.id);
  assert.notEqual(customerA.id, customerB.id);

  const anonymous = await fetch(base + '/api/customer/me');
  assert.equal(anonymous.status, 401);

  async function call(route, cookie, method = 'GET', body) {
    return fetch(base + route, {
      method,
      headers: {
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  }

  const savedAResponse = await call('/api/saved-searches', cookieA, 'POST', {
    name: 'A private search', filters: { city: 'Riyadh' }, user_id: customerB.id
  });
  const savedBResponse = await call('/api/saved-searches', cookieB, 'POST', {
    name: 'B private search', filters: { city: 'Jeddah' }, user_id: customerA.id
  });
  assert.equal(savedAResponse.status, 201);
  assert.equal(savedBResponse.status, 201);
  const savedA = await savedAResponse.json();
  const savedB = await savedBResponse.json();
  assert.equal(Object.hasOwn(savedA, 'user_id'), false);

  const searchesA = await (await call('/api/saved-searches', cookieA)).json();
  const searchesB = await (await call('/api/saved-searches', cookieB)).json();
  assert.deepEqual(searchesA.items.map(item => item.name), ['A private search']);
  assert.deepEqual(searchesB.items.map(item => item.name), ['B private search']);

  const crossDelete = await call('/api/saved-searches/' + savedA.id, cookieB, 'DELETE');
  assert.equal(crossDelete.status, 404);
  const ownerDelete = await call('/api/saved-searches/' + savedA.id, cookieA, 'DELETE');
  assert.equal(ownerDelete.status, 200);

  const alertAResponse = await call('/api/alerts', cookieA, 'POST', {
    name: 'A alert', filters: { activity: 'IT' }, channels: ['in_app'], user_id: customerB.id
  });
  assert.equal(alertAResponse.status, 201);
  const alertA = await alertAResponse.json();
  const alertsB = await (await call('/api/alerts', cookieB)).json();
  assert.equal(alertsB.items.length, 0);
  const crossAlertUpdate = await call('/api/alerts/' + alertA.id, cookieB, 'PUT', { enabled: false });
  assert.equal(crossAlertUpdate.status, 404);
  const ownerAlertUpdate = await call('/api/alerts/' + alertA.id, cookieA, 'PUT', { enabled: false });
  assert.equal(ownerAlertUpdate.status, 200);
  assert.equal((await ownerAlertUpdate.json()).enabled, false);

  const requestAResponse = await call('/api/services/request', cookieA, 'POST', {
    service_code: 'boq', details: { tender: 'T-100' }, user_id: customerB.id
  });
  assert.equal(requestAResponse.status, 201);
  const requestsA = await (await call('/api/services/requests', cookieA)).json();
  const requestsB = await (await call('/api/services/requests', cookieB)).json();
  assert.equal(requestsA.items.length, 1);
  assert.equal(requestsA.items[0].service_code, 'boq');
  assert.equal(requestsB.items.length, 0);

  const notificationA = await pool.query(
    'insert into notifications(user_id,title) values($1,$2) returning id',
    [customerA.id, 'A notification']
  );
  await pool.query('insert into notifications(user_id,title) values($1,$2)', [customerB.id, 'B notification']);
  const notificationsA = await (await call('/api/notifications', cookieA)).json();
  const notificationsB = await (await call('/api/notifications', cookieB)).json();
  assert.deepEqual(notificationsA.items.map(item => item.title), ['A notification']);
  assert.deepEqual(notificationsB.items.map(item => item.title), ['B notification']);

  const crossRead = await call('/api/notifications/' + notificationA.rows[0].id + '/read', cookieB, 'POST', {});
  assert.equal(crossRead.status, 404);
  const ownerRead = await call('/api/notifications/' + notificationA.rows[0].id + '/read', cookieA, 'POST', {});
  assert.equal(ownerRead.status, 200);

  await pool.query(
    'insert into subscriptions(user_id,plan_code,status) values($1,$2,$3),($4,$5,$6)',
    [customerA.id, 'A_PLAN', 'active', customerB.id, 'B_PLAN', 'active']
  );
  const subscriptionA = await (await call('/api/subscription', cookieA)).json();
  const subscriptionB = await (await call('/api/subscription', cookieB)).json();
  assert.equal(subscriptionA.subscription.plan_code, 'A_PLAN');
  assert.equal(subscriptionB.subscription.plan_code, 'B_PLAN');

  const changeSubscription = await call('/api/subscription/change', cookieA, 'POST', { plan_code: 'other' });
  assert.equal(changeSubscription.status, 503);
});
