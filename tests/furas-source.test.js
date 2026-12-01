import test from 'node:test';
import assert from 'node:assert/strict';
import { dateOnly, mappedStatus } from '../furas-source.js';

test('Furas statuses map to normalized platform statuses', () => {
  assert.equal(mappedStatus('Announced'), 'open');
  assert.equal(mappedStatus('New'), 'open');
  assert.equal(mappedStatus('Postponed'), 'postponed');
  assert.equal(mappedStatus('Cancelled'), 'cancelled');
  assert.equal(mappedStatus('Deleted'), 'closed');
});

test('dateOnly converts ArcGIS epoch milliseconds to UTC date', () => {
  assert.equal(dateOnly(Date.UTC(2026, 11, 1)), '2026-12-01');
});

test('dateOnly handles missing and invalid values safely', () => {
  assert.equal(dateOnly(null), null);
  assert.equal(dateOnly(undefined), null);
  assert.equal(dateOnly('not-a-date'), null);
});
