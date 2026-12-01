import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../server.js';

async function withServer(app, run) {
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

function fakePool() {
  return {
    async query(sql) {
      if (sql === 'select 1') return { rows: [{ '?column?': 1 }] };
      if (sql.includes('from tenders where')) return { rows: [] };
      return { rows: [], rowCount: 0 };
    }
  };
}

test('customer-owned API endpoints fail closed without a verified identity provider', async () => {
  const app = createApp({ pool: fakePool(), env: {} });
  await withServer(app, async base => {
    for (const [method, route] of [
      ['GET', '/api/saved-searches'],
      ['POST', '/api/alerts'],
      ['GET', '/api/notifications'],
      ['POST', '/api/subscription/change'],
      ['POST', '/api/services/request'],
      ['GET', '/api/services/requests']
    ]) {
      const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      assert.equal(response.status, 503, `${method} ${route}`);
      assert.equal((await response.json()).error, 'customer_auth_not_configured');
    }
  });
});

test('admin routes reject missing credentials and accept only the configured bearer token', async () => {
  const app = createApp({ pool: fakePool(), env: { SOURCE_SYNC_TOKEN: 'a-long-test-secret' } });
  await withServer(app, async base => {
    const denied = await fetch(base + '/api/admin/status');
    assert.equal(denied.status, 401);
    const allowed = await fetch(base + '/api/admin/status', { headers: { authorization: 'Bearer a-long-test-secret' } });
    assert.equal(allowed.status, 200);
  });
});

test('web process does not expose repository source files or directory listings', async () => {
  const app = createApp({ pool: fakePool(), env: {} });
  await withServer(app, async base => {
    assert.equal((await fetch(base + '/server.js')).status, 404);
    assert.equal((await fetch(base + '/schema.sql')).status, 404);
    assert.equal((await fetch(base + '/auth.js')).status, 404);
    assert.equal((await fetch(base + '/customer.html')).status, 404);
  });
});

test('public tenders and service catalogue remain read-only and available', async () => {
  const app = createApp({ pool: fakePool(), env: {} });
  await withServer(app, async base => {
    const tenders = await fetch(base + '/api/tenders');
    assert.equal(tenders.status, 200);
    assert.deepEqual((await tenders.json()).items, []);
    const services = await fetch(base + '/api/services');
    assert.equal(services.status, 200);
    assert.ok((await services.json()).length > 0);
  });
});
