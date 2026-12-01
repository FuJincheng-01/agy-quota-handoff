import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const binary = fileURLToPath(new URL('../../backend/agy-auth.exe', import.meta.url));
const env = { ...process.env, AGY_AUTH_NO_UPDATE_CHECK: '1' };
const validId = /^[a-z0-9][a-z0-9_.-]{0,95}$/i;

export function parseUsage(stdout) {
  const response = JSON.parse(stdout);
  if (response?.schema_version !== 1 || response.command !== 'usage') {
    throw new Error('backend_response_unrecognized');
  }
  if (response.error?.code === 'account_not_found') return [];
  if (!Array.isArray(response.data?.accounts)) throw new Error('backend_usage_failed');
  return response.data.accounts.filter(row => validId.test(row.id ?? '') && typeof row.email === 'string');
}

export async function loadAccounts() {
  try {
    const { stdout } = await exec(binary, ['usage', '--all', '--json'], {
      env, windowsHide: true, timeout: 100_000, maxBuffer: 1_048_576
    });
    return parseUsage(stdout);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('backend_missing');
    if (typeof error.stdout === 'string' && error.stdout.trim()) return parseUsage(error.stdout);
    throw new Error('backend_usage_failed');
  }
}

export async function startAccountSwitch(id) {
  if (!validId.test(id)) throw new Error('invalid_account_id');
  const child = spawn(binary, ['switch', '--target=desktop', '--close-desktop', '--relaunch', '--json', id],
    { env, detached: true, windowsHide: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.on('error', () => reject(new Error('backend_switch_launch_failed')));
  });
  child.unref();
}
