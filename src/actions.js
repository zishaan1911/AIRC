import { spawn } from 'node:child_process';
import { resolveCursorSpawn } from './bins.js';
import { resolveSafePath } from './security.js';

/** Open a file or workspace folder inside Cursor or Antigravity IDE. */
export function openInIde({ ide, targetPath, line, allowedRoots }) {
  const safePath = resolveSafePath(targetPath, allowedRoots);
  if (ide === 'antigravity') {
    const cli = process.env.ANTIGRAVITY_CLI;
    if (!cli) {
      return {
        ok: false,
        message: 'Antigravity CLI is not configured. Set ANTIGRAVITY_CLI to enable opening files in Antigravity.'
      };
    }
    const child = spawn(cli, [safePath], { shell: false, detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true, message: `Opened ${safePath} in Antigravity` };
  }

  const lineNum = Number.parseInt(line, 10);
  const args = Number.isInteger(lineNum) && lineNum > 0 ? ['-g', `${safePath}:${lineNum}`] : ['-r', safePath];
  const { bin, args: finalArgs, env } = resolveCursorSpawn(args);
  const child = spawn(bin, finalArgs, { env, shell: false, detached: true, stdio: 'ignore' });
  child.unref();
  return { ok: true, message: `Opened ${safePath} in Cursor` };
}

/** Run a quick terminal command with optional remote approval and live SSE output. */
export async function runTerminalCommand({
  taskId,
  command,
  cwd,
  requireApproval = true,
  allowedRoots,
  bus,
  approvals,
  tasks
}) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Command is required');
  }
  const safeCwd = resolveSafePath(cwd || allowedRoots[0], allowedRoots);

  if (requireApproval) {
    const { approved } = await approvals.request({
      target: 'terminal',
      kind: 'shell',
      title: 'Run terminal command',
      detail: `${safeCwd}> ${command}`
    });
    if (!approved) {
      bus.emit('chunk', { taskId, target: 'terminal', text: '[Command rejected]\n' });
      bus.emit('task_done', { taskId, target: 'terminal', code: -1, status: 'rejected' });
      return;
    }
  }

  const bin = process.platform === 'win32' ? 'powershell.exe' : 'sh';
  const args = process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-c', command];
  const child = spawn(bin, args, { cwd: safeCwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  tasks.set(taskId, { id: taskId, target: 'terminal', cwd: safeCwd, stop: () => child.kill() });

  child.stdout.on('data', (d) => bus.emit('chunk', { taskId, target: 'terminal', text: d.toString('utf8') }));
  child.stderr.on('data', (d) => bus.emit('chunk', { taskId, target: 'terminal', text: d.toString('utf8'), stream: 'stderr' }));
  child.on('error', (err) => {
    tasks.delete(taskId);
    bus.emit('task_done', { taskId, target: 'terminal', code: -1, error: err.message });
  });
  child.on('close', (code) => {
    tasks.delete(taskId);
    bus.emit('task_done', { taskId, target: 'terminal', code });
  });
}
