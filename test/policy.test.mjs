import assert from 'node:assert/strict';
import test from 'node:test';
import { accountQuota, assessProgress, chooseAccount, liveQuota, lowQuota, settingsFor } from '../sidecars/handoff/policy.mjs';

const settings = settingsFor({ enabled: true, group: 'gemini', fiveHourThreshold: 15,
  weeklyThreshold: 5, minimumFiveHour: 30, minimumWeekly: 10, pollSeconds: 30 });
const candidate = (id, fiveHour, weekly, options = {}) => ({ id, last_used: 1,
  disabled: false, quota: { fiveHour, weekly }, ...options });

test('recognizes the correct quota group and only measured low limits', () => {
  const input = { response: { groups: [{ buckets: [
    { bucketId: 'gemini-5h', remainingFraction: 0.1495 },
    { bucketId: 'gemini-weekly', remainingFraction: 0.93 },
    { bucketId: '3p-5h', remainingFraction: 0.98 }
  ] }] } };
  const live = liveQuota(input, 'gemini');
  assert.deepEqual(live, { fiveHour: 15, weekly: 93 });
  assert.equal(lowQuota(live, settings), true);
  assert.equal(lowQuota(liveQuota(input, '3p'), settings), false);
  assert.equal(lowQuota(liveQuota({}, 'gemini'), settings), false);
});

test('preserves known zeroes, rejects stale rows and skips partial or depleted quota', () => {
  const now = 1_000_000;
  const all = { updated_at: new Date(now).toISOString(), groups: [{ buckets: [
    { id: 'gemini-5h', remaining_percent: 56 }, { id: 'gemini-weekly', remaining_percent: 0 }
  ] }] };
  assert.deepEqual(accountQuota(all, 'gemini', now), { fiveHour: 56, weekly: 0 });
  assert.equal(accountQuota({ ...all, usage_error: 'network' }, 'gemini', now), null);
  assert.equal(accountQuota(all, 'gemini', now + 241_000), null);
  const rows = [candidate('current', 90, 90), candidate('weekly-empty', 100, 0),
    candidate('unknown', 100, null)];
  assert.equal(chooseAccount(rows, 'current', {}, now, settings), undefined);
});

test('rotates among eligible accounts without bouncing back during cooldown', () => {
  const rows = [candidate('a', 80, 80), candidate('b', 35, 85), candidate('c', 90, 90)];
  assert.equal(chooseAccount(rows, 'a', { c: 950_000 }, 1_000_000, settings).id, 'b');
  assert.equal(chooseAccount(rows, 'b', { a: 850_000, c: 300_000 }, 1_000_000, settings).id, 'c');
});

test('confirms a new model output in the same conversation, including a finished turn', () => {
  const job = { userIndex: 4 };
  assert.equal(assessProgress(job, { userIndex: 4, running: 1 }, { output: false }), 'pending');
  assert.equal(assessProgress(job, { userIndex: 4, running: 0 }, { output: true }), 'continued');
  assert.equal(assessProgress(job, { userIndex: 9, running: 0 }, { output: true }), 'new_user_turn');
  assert.equal(assessProgress(job, { userIndex: 4, running: 1 }, {}, true), 'running_unverified');
  assert.equal(assessProgress(job, null, {}, true), 'continuation_unverified');
  assert.equal(assessProgress({ userIndex: 4, rescueSent: true }, { userIndex: 9 }, { output: true, outputIndex: 10 }), 'pending');
  const rescue = { userIndex: 4, rescueSent: true, rescueAccepted: true };
  assert.equal(assessProgress(rescue, { userIndex: 9 }, { output: true, outputIndex: 8 }), 'pending');
  assert.equal(assessProgress(rescue, { userIndex: 9 }, { output: true, outputIndex: 10 }), 'resumed');
});
