import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const home = process.env.USERPROFILE;
const appPath = join(home, '.gemini', 'antigravity');
const cockpitPath = join(home, '.antigravity_cockpit');
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const validPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535;
const exec = promisify(execFile);
const fileJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
export const identity = email => String(email ?? '').trim().toLowerCase();

export async function cockpitAutoSwitchIsOn() {
  const config = await fileJson(join(cockpitPath, 'config.json'));
  return config.auto_switch_enabled === true;
}

export async function desktop() {
  const dir = join(appPath, 'daemon');
  const files = await readdir(dir);
  const live = [];
  for (const name of files.filter(name => /^hub_\d+\.json$/.test(name))) {
    const record = await fileJson(join(dir, name)).catch(() => null);
    if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0
      || !validPort(record.httpPort) || name !== `hub_${record.httpPort}.json`
      || !record.csrfToken) continue;
    try { process.kill(record.pid, 0); } catch { continue; }
    live.push(record);
  }
  const nativePort = Number(process.env.ANTIGRAVITY_LS_ADDRESS?.split(':').at(-1));
  const daemon = live.length === 1 ? live[0] : live.find(row => row.httpPort === nativePort);
  if (!daemon) throw new Error('desktop_endpoint_unavailable');
  return daemon;
}

export async function desktopRpc(daemon, method, body = {}) {
  const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-codeium-csrf-token': daemon.csrfToken
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000)
  });
  if (!response.ok) throw new Error(`desktop_http_${response.status}`);
  return response.json();
}

export async function usingCockpit(action) {
  const server = await fileJson(join(cockpitPath, 'server.json'));
  if (!validPort(server.ws_port) || server.automation_version !== 1 || !server.auth_token
    || !Number.isSafeInteger(server.pid) || server.pid <= 0) {
    throw new Error('cockpit_automation_unavailable');
  }
  try { process.kill(server.pid, 0); }
  catch { throw new Error('cockpit_unavailable'); }
  const ws = new WebSocket(`ws://127.0.0.1:${server.ws_port}`);
  const pending = new Map();
  ws.addEventListener('message', ({ data }) => {
    let message;
    try { message = JSON.parse(data); } catch { return; }
    const payload = message.payload;
    const slot = pending.get(payload?.requestId ?? payload?.request_id);
    if (!slot) return;
    if (message.type === slot.type && payload.status !== 'error') slot.finish(null, payload);
    else if (message.type === 'response.error' || payload.status === 'error') slot.finish('cockpit_request_failed');
  });
  const close = () => { for (const slot of pending.values()) slot.finish('cockpit_disconnected'); };
  ws.addEventListener('close', close);
  ws.addEventListener('error', close);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('cockpit_connect_timeout')), 3000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('cockpit_unavailable')); }, { once: true });
    });
    const request = (type, responseType, payload, timeoutMs) => new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => finish('cockpit_request_timeout'), timeoutMs);
      function finish(code, value) {
        clearTimeout(timer);
        pending.delete(requestId);
        if (code) reject(new Error(code));
        else resolve(value);
      }
      pending.set(requestId, { type: responseType, finish });
      try { ws.send(JSON.stringify({ type, payload: payload(requestId) })); }
      catch { finish('cockpit_disconnected'); }
    });
    const automation = (command, timeoutMs) => request('request.automation', 'response.automation',
      requestId => ({ version: 1, requestId, authToken: server.auth_token, command: { platform: 'antigravity', ...command } }), timeoutMs);
    return await action({
      accounts: async () => (await request('request.get_accounts', 'response.accounts', request_id => ({ request_id }), 4000)).accounts,
      quota: async (accountId, refresh) => (await automation({ operation: 'quota', accountId, refresh }, 40_000)).data.quota,
      restartSwitch: account_id => request('request.switch_account', 'response.success',
        request_id => ({ request_id, account_id, runtime_target: 'antigravity', launch_on_switch: true }), 120_000)
    });
  } finally { ws.close(); }
}

function queryDb(path, query, args = []) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(query).all(...args); }
  finally { db.close(); }
}

function summaries(select, args) {
  return queryDb(join(appPath, 'conversation_summaries.db'), `
    SELECT conversation_id AS id, status = 'CASCADE_RUN_STATUS_RUNNING' AS running,
      last_user_input_step_index AS userIndex
    FROM conversation_summaries WHERE ${select}`, args);
}

function steps(id, query, args = []) {
  if (!idPattern.test(id)) throw new Error('invalid_conversation_id');
  return queryDb(join(appPath, 'conversations', `${id}.db`), query, args);
}

export function activeConversations() {
  return summaries("status = 'CASCADE_RUN_STATUS_RUNNING' AND killed = 0 AND coalesce(parent_conversation_id, '') = '' AND step_count > 0")
    .map(row => ({ id: row.id, userIndex: row.userIndex,
      baseline: steps(row.id, 'SELECT coalesce(max(idx), -1) AS idx FROM steps')[0].idx }));
}

export function inspectConversation(id, baseline) {
  const current = summaries('conversation_id = ? AND killed = 0', [id])[0];
  if (!current) return { current };
  const [latest] = steps(id, `
    SELECT coalesce(max(idx), -1) AS latest FROM steps`);
  // Antigravity 2.36.0: step_type 15 is PLANNER_RESPONSE and status 3 is complete.
  const [response] = steps(id, `
    SELECT max(idx) AS outputIndex FROM steps
    WHERE idx > ? AND step_type = 15 AND status = 3 AND error_details IS NULL`, [baseline]);
  const [failure] = steps(id, `
    SELECT idx, error_details AS details FROM steps
    WHERE idx > ? AND error_details IS NOT NULL ORDER BY idx DESC LIMIT 1`, [baseline]);
  const isQuotaFailure = failure && /insufficient\s+(?:ai\s+)?credits|usage limit (?:reached|exceeded)|quota (?:exhausted|exceeded)|AI\s*积分余额不足|额度(?:不足|已耗尽)/i
    .test(Buffer.from(failure.details).toString('utf8'));
  const quotaFailure = Boolean(isQuotaFailure && failure.idx >= (response.outputIndex ?? -1));
  return { current, latest: latest.latest, output: !quotaFailure && response.outputIndex !== null,
    outputIndex: response.outputIndex, quotaFailure };
}

export async function sendContinuation(daemon, id) {
  if (!idPattern.test(id)) throw new Error('invalid_conversation_id');
  const binary = join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
  await exec(binary, ['agentapi', 'send-message', id,
    '额度已恢复。请在当前会话中从中断处继续原任务。先检查此前已启动的命令、子任务和已有结果，避免重复执行已完成或仍在运行的步骤。'], {
    env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${daemon.httpPort}`,
      ANTIGRAVITY_CSRF_TOKEN: daemon.csrfToken },
    windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024
  });
}
