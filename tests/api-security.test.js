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

test('customer routes require a session and carry the authenticated customer identity', async () => {
  const auth = {
    handler: async () => new Response('auth route ready'),
    api: {
      async getSession({ headers }) {
        const id = headers.get('x-test-session');
        return id ? { user: { id, email: `${id}@example.test`, name: id } } : null;
      }
    }
  };
  const app = createApp({
    pool: fakePool(),
    auth,
    env: { CUSTOMER_APP_ORIGINS: 'http://localhost:3000' }
  });

  await withServer(app, async base => {
    const anonymous = await fetch(base + '/api/customer/me');
    assert.equal(anonymous.status, 401);

    const first = await fetch(base + '/api/customer/me', { headers: { 'x-test-session': 'customer-a' } });
    assert.equal(first.status, 200);
    assert.equal((await first.json()).id, 'customer-a');

    const second = await fetch(base + '/api/customer/me', { headers: { 'x-test-session': 'customer-b' } });
    assert.equal(second.status, 200);
    assert.equal((await second.json()).id, 'customer-b');

    const protectedResource = await fetch(base + '/api/alerts', { headers: { 'x-test-session': 'customer-a' } });
    assert.equal(protectedResource.status, 501);
    assert.equal((await protectedResource.json()).error, 'customer_endpoint_not_implemented');
  });
});

test('customer API rejects unapproved browser origins', async () => {
  const app = createApp({
    pool: fakePool(),
    env: { CUSTOMER_APP_ORIGINS: 'https://approved.example' }
  });
  await withServer(app, async base => {
    const response = await fetch(base + '/api/customer/me', { headers: { origin: 'https://unapproved.example' } });
    assert.equal(response.status, 403);
  });
});
