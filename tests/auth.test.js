import test from 'node:test';
import assert from 'node:assert/strict';
import { hasValidBearerToken } from '../auth.js';

test('admin bearer token accepts only an exact configured secret', () => {
  assert.equal(hasValidBearerToken('Bearer secret-value', 'secret-value'), true);
  assert.equal(hasValidBearerToken('Bearer wrong-value', 'secret-value'), false);
});

test('admin bearer token rejects missing, malformed, and unconfigured credentials', () => {
  assert.equal(hasValidBearerToken(undefined, 'secret-value'), false);
  assert.equal(hasValidBearerToken('secret-value', 'secret-value'), false);
  assert.equal(hasValidBearerToken('Bearer secret-value', ''), false);
  assert.equal(hasValidBearerToken('Bearer ', 'secret-value'), false);
});
