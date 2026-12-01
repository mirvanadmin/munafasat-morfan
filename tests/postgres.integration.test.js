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
});
