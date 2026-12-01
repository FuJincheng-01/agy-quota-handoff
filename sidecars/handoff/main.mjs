import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { accountQuota, assessProgress, chooseAccount, liveQuota, lowQuota, settingsFor } from './policy.mjs';
import {
  activeConversations, desktop, desktopRpc, identity, inspectConversation, sendContinuation
} from './host.mjs';
import { loadAccounts, startAccountSwitch } from './backend.mjs';

const directory = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
if (!directory) throw new Error('Antigravity did not provide the sidecar data directory');
const statePath = join(directory, 'state.json');
const log = (event, details = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...details }));
const safeError = error => /^[a-z][a-z0-9_]{2,70}$/.test(error?.message) ? error.message : 'local_interface_unavailable';

await mkdir(directory, { recursive: true });
const saved = await readFile(statePath, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return '{}';
});
const previous = JSON.parse(saved);
const state = previous.schema === 2 ? previous : { schema: 2, lastUsed: {}, nextAttempt: 0 };
let lastLog = '';

async function save() {
  const temp = `${statePath}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state, null, 2) + '\n');
  await rename(temp, statePath);
}

async function status(event, details = {}) {
  const message = JSON.stringify([event, details]);
  if (message === lastLog) return;
  lastLog = message;
  state.status = { at: new Date().toISOString(), event, ...details };
  await save();
  log(event, details);
}

async function desktopAccount(daemon) {
  const user = await desktopRpc(daemon, 'GetUserStatus');
  return identity(user?.userStatus?.email);
}

async function verify(daemon) {
  const job = state.pending;
  const now = Date.now();
  const email = await desktopAccount(daemon);
  if (email !== job.targetEmail || daemon.pid === job.sourcePid) {
    if (now < job.accountDeadline) return;
    state.lastResult = { at: now, account: 'unverified', conversations: [] };
    state.requiresReview = true;
    delete state.pending;
    await save();
    return status('switch_unverified');
  }
  if (!job.accountVerified) {
    job.accountVerified = now;
    state.lastUsed[job.targetId] = now;
    for (const item of job.conversations) {
      try {
        const evidence = inspectConversation(item.id, item.baseline);
        // An error recorded before the restart can be actionable, but output
        // must be observed after the new desktop account has been confirmed.
        item.quotaFailureBeforeVerification = evidence.quotaFailure;
        item.verifiedBaseline = evidence.latest ?? item.baseline;
      } catch {}
    }
    await save();
    await status('switch_verified', { conversations: job.conversations.length });
  }

  const final = now - job.accountVerified >= 4 * 60_000;
  for (const item of job.conversations.filter(row => !row.result)) {
    let evidence;
    try { evidence = inspectConversation(item.id, item.verifiedBaseline ?? item.baseline); }
    catch { if (final) item.result = 'conversation_unreadable'; continue; }
    const result = assessProgress(item, evidence.current, evidence, final);
    if (result !== 'pending') {
      item.result = result;
      await save();
      continue;
    }
    const knownQuotaError = evidence.quotaFailure || (item.quotaFailureBeforeVerification
      && evidence.latest === item.verifiedBaseline);
    if (knownQuotaError && evidence.current && !evidence.current.running && !evidence.current.busy && !item.rescueSent
      && evidence.current.userIndex === item.userIndex && now - job.accountVerified >= 20_000) {
      // Persist before sending so an uncertain response is never retried.
      item.rescueSent = true;
      item.verifiedBaseline = evidence.latest;
      await save();
      try {
        await sendContinuation(daemon, item.id);
        item.rescueAccepted = true;
        await save();
      } catch (error) {
        log('continue_request_unconfirmed', { code: safeError(error) });
      }
    }
  }
  if (job.conversations.some(item => !item.result)) return;
  const conversations = job.conversations.map(item => ({ id: item.id, result: item.result }));
  state.lastResult = { at: now, account: 'verified', conversations };
  delete state.pending;
  await save();
  return status('handoff_finished', { outcomes: conversations.map(item => item.result) });
}

async function rotate(daemon, quota, settings) {
  const activeEmail = await desktopAccount(daemon);
  const before = activeConversations();
  const accounts = await loadAccounts();
  if (!accounts.length) return status('waiting_for_enrollment');
  const byEmail = Map.groupBy(accounts.filter(row => identity(row.email)), row => identity(row.email));
  const matches = byEmail.get(activeEmail);
  if (matches?.length !== 1) return status('desktop_account_not_managed', { quota });
  const current = matches[0];
  const now = Date.now();
  const eligible = accounts.filter(row => byEmail.get(identity(row.email))?.length === 1)
    .map(row => ({ ...row, quota: accountQuota(row, settings.group, now) }));
  const target = chooseAccount(eligible, current.id, state.lastUsed, now, settings);
  if (!target) return status('waiting_for_account_quota', { quota });
  if ((await desktop()).pid !== daemon.pid || await desktopAccount(daemon) !== activeEmail) return;
  const latestQuota = liveQuota(await desktopRpc(daemon, 'RetrieveUserQuotaSummary', { forceRefresh: true }), settings.group);
  if (!lowQuota(latestQuota, settings)) return status('monitoring', { group: settings.group, quota: latestQuota });

  const currentRuns = activeConversations();
  const conversations = new Map(currentRuns.map(row => [row.id, row]));
  for (const row of before.filter(row => !conversations.has(row.id))) {
    try {
      const evidence = inspectConversation(row.id, row.baseline);
      if (evidence.quotaFailure && evidence.current?.userIndex === row.userIndex) conversations.set(row.id, row);
    } catch {}
  }
  if (!settingsFor(JSON.parse(await readFile(new URL('settings.json', import.meta.url), 'utf8'))).enabled
    || (await desktop()).pid !== daemon.pid || await desktopAccount(daemon) !== activeEmail) return;
  const requestedAt = Date.now();
  state.lastUsed[current.id] = requestedAt;
  state.nextAttempt = requestedAt + 10 * 60_000;
  state.pending = { targetId: target.id, targetEmail: identity(target.email), sourcePid: daemon.pid,
    accountDeadline: requestedAt + 3 * 60_000, conversations: [...conversations.values()] };
  await save();
  await status('switch_requested', { quota: latestQuota, conversations: conversations.size });
  await startAccountSwitch(target.id);
}

log('sidecar_started');
while (true) {
  let interval = 30_000;
  try {
    const settings = settingsFor(JSON.parse(await readFile(new URL('settings.json', import.meta.url), 'utf8')));
    interval = settings.pollSeconds * 1000;
    if (!settings.enabled) await status('paused');
    else if (state.pending) {
      interval = 5000;
      if (Date.now() >= state.pending.accountDeadline && !state.pending.accountVerified) {
        state.lastResult = { at: Date.now(), account: 'unverified', conversations: [] };
        state.requiresReview = true;
        delete state.pending;
        await save();
        await status('switch_unverified');
      } else await verify(await desktop());
    } else if (state.requiresReview) await status('switch_unverified');
    else {
      const daemon = await desktop();
      const quota = liveQuota(await desktopRpc(daemon, 'RetrieveUserQuotaSummary', { forceRefresh: true }), settings.group);
      if (quota.fiveHour === null) await status('waiting_for_quota_data', { group: settings.group });
      else if (!lowQuota(quota, settings)) await status('monitoring', { group: settings.group, quota });
      else if (Date.now() >= state.nextAttempt) {
        state.nextAttempt = Date.now() + 2 * 60_000;
        await save();
        await rotate(daemon, quota, settings);
        if (state.pending) interval = 5000;
      } else if (!['waiting_for_account_quota', 'waiting_for_enrollment', 'desktop_account_not_managed'].includes(state.status?.event)) {
        await status('switch_cooldown', { quota });
      }
    }
  } catch (error) {
    await status(state.pending ? 'awaiting_handoff_verification' : 'monitor_error', { code: safeError(error) });
  }
  await wait(interval);
}
