import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { accountQuota, assessProgress, chooseAccount, liveQuota, lowQuota, settingsFor } from './policy.mjs';
import {
  activeConversations, cockpitAutoSwitchIsOn, desktop, desktopRpc, identity,
  inspectConversation, sendContinuation, usingCockpit
} from './host.mjs';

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
const state = JSON.parse(saved);
state.lastUsed ??= {};
state.nextAttempt ??= 0;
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
    if (knownQuotaError && evidence.current && !evidence.current.running && !item.rescueSent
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

async function findCandidate(cockpit, accounts, currentId, settings) {
  const freshQuota = snapshot => {
    const age = Date.now() - snapshot?.updatedAt * 1000;
    return Number.isFinite(age) && age >= -60_000 && age < 4 * 60_000
      ? accountQuota(snapshot, settings.group) : null;
  };
  const eligible = accounts.filter(row => row.id !== currentId && !row.disabled && identity(row.email)
    && Date.now() - (state.lastUsed[row.id] ?? 0) >= 10 * 60_000);
  const ordered = eligible.sort((a, b) => (state.lastUsed[a.id] ?? 0) - (state.lastUsed[b.id] ?? 0)
    || a.last_used - b.last_used);
  for (const account of ordered) {
    try {
      const stored = await cockpit.quota(account.id, false);
      const quota = freshQuota(stored) ?? freshQuota(await cockpit.quota(account.id, true));
      const selected = chooseAccount([{ ...account, quota }], currentId, state.lastUsed, Date.now(), settings);
      if (selected) return selected;
    } catch (error) { log('candidate_quota_unavailable', { code: safeError(error) }); }
  }
  return null;
}

async function rotate(daemon, quota, settings) {
  return usingCockpit(async cockpit => {
    const activeEmail = await desktopAccount(daemon);
    const accounts = await cockpit.accounts();
    const matches = accounts.filter(row => identity(row.email) === activeEmail && activeEmail);
    if (matches.length !== 1) return status('desktop_account_not_managed', { quota });
    const current = matches[0];
    const target = await findCandidate(cockpit, accounts, current.id, settings);
    if (!target) return status('waiting_for_account_quota', { quota });
    if (await desktopAccount(daemon) !== activeEmail) return;
    const latestQuota = liveQuota(await desktopRpc(daemon, 'RetrieveUserQuotaSummary', { forceRefresh: true }), settings.group);
    if (!lowQuota(latestQuota, settings)) return status('monitoring', { group: settings.group, quota: latestQuota });

    const conversations = activeConversations();
    if (await cockpitAutoSwitchIsOn()) return status('paused_cockpit_auto_switch_on');
    if ((await desktop()).pid !== daemon.pid || await desktopAccount(daemon) !== activeEmail) return;
    const now = Date.now();
    state.lastUsed[current.id] = now;
    state.nextAttempt = now + 10 * 60_000;
    state.pending = { targetId: target.id, targetEmail: identity(target.email), sourcePid: daemon.pid,
      accountDeadline: now + 3 * 60_000, conversations };
    await save();
    await status('switch_requested', { quota: latestQuota, conversations: conversations.length });
    await cockpit.restartSwitch(target.id);
  });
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
        delete state.pending;
        await save();
        await status('switch_unverified');
      } else await verify(await desktop());
    } else if (await cockpitAutoSwitchIsOn()) await status('paused_cockpit_auto_switch_on');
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
      } else if (state.status?.event !== 'waiting_for_account_quota') await status('switch_cooldown', { quota });
    }
  } catch (error) {
    await status(state.pending ? 'awaiting_handoff_verification' : 'monitor_error', { code: safeError(error) });
  }
  await wait(interval);
}
