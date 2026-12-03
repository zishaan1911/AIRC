import { spawn } from 'node:child_process';
import { resolveCursorAgentBin, resolveCursorSpawn } from '../bins.js';

export function listSessions(allowedRoots = []) {
  return allowedRoots.map((root) => ({ id: root, title: `Workspace: ${root}` }));
}

/** Run a prompt in Cursor via cursor-agent CLI if installed, or open Cursor Agent Window. */
export function runPrompt({ taskId, prompt, cwd, bus, tasks }) {
  const agentBin = resolveCursorAgentBin();
  if (agentBin) {
    const child = spawn(agentBin, ['-p', prompt], { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    tasks.set(taskId, { id: taskId, target: 'cursor', cwd, stop: () => child.kill() });
    child.stdout.on('data', (d) => bus.emit('chunk', { taskId, target: 'cursor', text: d.toString('utf8') }));
    child.stderr.on('data', (d) => bus.emit('chunk', { taskId, target: 'cursor', text: d.toString('utf8'), stream: 'stderr' }));
    child.on('error', (err) => {
      tasks.delete(taskId);
      bus.emit('task_done', { taskId, target: 'cursor', code: -1, error: err.message });
    });
    child.on('close', (code) => {
      tasks.delete(taskId);
      bus.emit('task_done', { taskId, target: 'cursor', code });
    });
    return;
  }

  // shortcut: cursor-agent CLI not installed; opens Cursor Agent Window (--glass), upgrade by installing cursor-agent
  const { bin, args, env } = resolveCursorSpawn(['--glass', cwd]);
  const child = spawn(bin, args, { cwd, env, shell: false, detached: true, stdio: 'ignore' });
  child.unref();
  bus.emit('chunk', {
    taskId,
    target: 'cursor',
    text: `Opened Cursor Agent Window for ${cwd}.\nNote: cursor-agent CLI is not installed on PATH, so headless prompt streaming is unavailable for Cursor directly. Use "Claude in Cursor" for full headless streaming in this workspace.\nPrompt:\n${prompt}\n`
  });
  bus.emit('task_done', { taskId, target: 'cursor', code: 0 });
}
