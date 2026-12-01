import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const home = process.env.USERPROFILE;
const appPath = join(home, '.gemini', 'antigravity');
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const validPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535;
const exec = promisify(execFile);
const fileJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
export const identity = email => String(email ?? '').trim().toLowerCase();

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

function queryDb(path, query, args = []) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(query).all(...args); }
  finally { db.close(); }
}

function summaries(select, args) {
  return queryDb(join(appPath, 'conversation_summaries.db'), `
    SELECT conversation_id AS id, status = 'CASCADE_RUN_STATUS_RUNNING' AS running,
      not_fully_idle AS busy,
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
