import test from 'node:test';
import assert from 'node:assert/strict';
import { createCustomerAuth } from '../customer-auth.js';

test('production authentication requires a fixed public base URL', () => {
  assert.throws(
    () => createCustomerAuth({
      pool: {},
      env: {
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'a-secret-value-with-more-than-thirty-two-characters'
      }
    }),
    /BETTER_AUTH_URL must be configured explicitly/
  );
});

test('authentication rejects missing or short secrets', () => {
  assert.throws(
    () => createCustomerAuth({ pool: {}, env: { NODE_ENV: 'test', BETTER_AUTH_SECRET: 'short' } }),
    /BETTER_AUTH_SECRET must contain at least 32 characters/
  );
});
