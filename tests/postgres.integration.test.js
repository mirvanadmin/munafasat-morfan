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
