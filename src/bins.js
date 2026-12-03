import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Resolve native Claude Code binary, avoiding Windows .ps1/.cmd shims. */
export function resolveClaudeBin() {
  if (process.env.AIRC_CLAUDE_BIN) return process.env.AIRC_CLAUDE_BIN;
  if (process.platform === 'win32') {
    const exe = path.join(
      process.env.APPDATA || '',
      'npm',
      'node_modules',
      '@anthropic-ai',
      'claude-code',
      'bin',
      'claude.exe'
    );
    if (fs.existsSync(exe)) return exe;
  }
  return 'claude';
}

/** Resolve Cursor CLI invocation without shell=true (avoids Windows .cmd EINVAL). */
export function resolveCursorSpawn(args = []) {
  const customExe = process.env.AIRC_CURSOR_EXE;
  const customCli = process.env.AIRC_CURSOR_CLI;
  if (customExe && customCli) {
    return {
      bin: customExe,
      args: [customCli, ...args],
      env: { ...process.env, VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' }
    };
  }
  if (process.platform === 'win32') {
    const base = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'cursor');
    const exe = path.join(base, 'Cursor.exe');
    const cli = path.join(base, 'resources', 'app', 'out', 'cli.js');
    if (fs.existsSync(exe) && fs.existsSync(cli)) {
      return {
        bin: exe,
        args: [cli, ...args],
        env: { ...process.env, VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' }
      };
    }
  }
  return { bin: 'cursor', args, env: process.env };
}

/** Return cursor-agent binary path if installed, otherwise null. */
export function resolveCursorAgentBin() {
  if (process.env.AIRC_CURSOR_AGENT_BIN) return process.env.AIRC_CURSOR_AGENT_BIN;
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, ['cursor-agent'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

/** Return Antigravity CLI (agy) binary path if installed, otherwise null. */
export function resolveAgyBin() {
  if (process.env.AIRC_AGY_BIN) return process.env.AIRC_AGY_BIN;
  if (process.platform === 'win32') {
    const exe = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(exe)) return exe;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, ['agy'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}
