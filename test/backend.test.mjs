import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage } from '../sidecars/handoff/backend.mjs';

test('accepts only the versioned agy-auth usage contract', () => {
  const envelope = { schema_version: 1, command: 'usage' };
  const entry = { id: 'acct_valid1', email: 'fixture@example.test', groups: [] };
  const accounts = [entry, { ...entry, id: '--all' }, { ...entry, id: 'some account' }];
  assert.deepEqual(parseUsage(JSON.stringify({ ...envelope, data: { accounts } })), [entry]);
  assert.deepEqual(parseUsage(JSON.stringify({ ...envelope, error: { code: 'account_not_found' } })), []);
  assert.throws(() => parseUsage(JSON.stringify({ ...envelope, schema_version: 2 })), /backend_response_unrecognized/);
  assert.throws(() => parseUsage(JSON.stringify({ ...envelope, error: { code: 'network' } })), /backend_usage_failed/);
});
