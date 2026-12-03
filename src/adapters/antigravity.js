import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAgyBin } from '../bins.js';

const config = {
  address: process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  projectId: process.env.ANTIGRAVITY_PROJECT_ID || ''
};

function getBrainDirs() {
  const home = os.homedir();
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(home, '.gemini', 'antigravity');
  return [...new Set([path.join(home, '.gemini', 'antigravity-cli', 'brain'), path.join(appData, 'brain')])];
}

export function isAntigravityConfigured() {
  return Boolean(resolveAgyBin() || (config.address && config.csrfToken));
}

export function setAntigravityConfig({ address, csrfToken, projectId }) {
  if (typeof address === 'string') config.address = address.trim().replace(/^https?:\/\//, '');
  if (typeof csrfToken === 'string') config.csrfToken = csrfToken.trim();
  if (typeof projectId === 'string') config.projectId = projectId.trim();
  return isAntigravityConfigured();
}

async function callConversationService(method, body) {
  if (!config.address || !config.csrfToken) {
    throw new Error('Antigravity LS is not configured (set ANTIGRAVITY_LS_ADDRESS & ANTIGRAVITY_CSRF_TOKEN)');
  }
  const res = await fetch(`http://${config.address}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': config.csrfToken
    },
    body: JSON.stringify(body || {})
  });
  if (!res.ok) {
    throw new Error(`Antigravity ${method} failed: HTTP ${res.status}`);
  }
  return res.json();
}

function cleanUserText(raw) {
  const match = String(raw || '').match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (match ? match[1] : String(raw || '')).trim();
}

function readTranscriptMessages(conversationId) {
  let transcriptPath = '';
  for (const dir of getBrainDirs()) {
    const candidate = path.join(dir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(candidate)) {
      transcriptPath = candidate;
      break;
    }
  }
  if (!transcriptPath) return null;

  const messages = [];
  for (const line of fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if ((obj.source === 'USER' || obj.source === 'USER_EXPLICIT' || obj.type === 'USER_INPUT') && typeof obj.content === 'string') {
        const text = cleanUserText(obj.content);
        if (text) messages.push({ role: 'user', text, timestamp: obj.created_at || '' });
      } else if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
        messages.push({ role: 'assistant', text: obj.content.trim(), timestamp: obj.created_at || '' });
      }
    } catch {}
  }
  return messages.slice(-100);
}

function listLocalBrainSessions() {
  const byId = new Map();
  for (const brainDir of getBrainDirs()) {
    if (!fs.existsSync(brainDir)) continue;
    for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const tp = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(tp)) continue;
      try {
        const stat = fs.statSync(tp);
        const prev = byId.get(entry.name);
        if (prev && prev.mtimeMs >= stat.mtimeMs) continue;
        const msgs = readTranscriptMessages(entry.name) || [];
        const firstUser = msgs.find((m) => m.role === 'user')?.text;
        byId.set(entry.name, {
          id: entry.name,
          title: (firstUser || entry.name).slice(0, 80),
          runState: 'RUN_STATE_IDLE',
          updatedAt: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs
        });
      } catch {}
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 20).map(({ mtimeMs, ...rest }) => rest);
}

export async function listSessions() {
  const local = listLocalBrainSessions();
  if (!config.address || !config.csrfToken) return local;
  try {
    const data = await callConversationService('ListConversations', { pageSize: 20, includeArchived: false });
    const remote = (data.conversations || []).map((c) => ({
      id: c.id,
      title: c.annotations?.title || c.state?.summary || c.id,
      runState: c.state?.runState || 'RUN_STATE_IDLE',
      updatedAt: c.state?.updateTime || c.metadata?.createTime || ''
    }));
    const seen = new Set(remote.map((r) => r.id));
    return [...remote, ...local.filter((l) => !seen.has(l.id))].slice(0, 20);
  } catch {
    return local;
  }
}

/** Read user and assistant messages from Antigravity's local transcript.jsonl or GetConversation. */
export async function getSessionMessages(conversationId) {
  if (typeof conversationId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
    throw new Error('Invalid session ID');
  }
  const fromFile = readTranscriptMessages(conversationId);
  if (fromFile) return fromFile;

  if (!config.address || !config.csrfToken) return [];
  try {
    const got = await callConversationService('GetConversation', { conversationId });
    const summary = got.state?.summary;
    return summary ? [{ role: 'assistant', text: summary, timestamp: got.state?.updateTime || '' }] : [];
  } catch {
    return [];
  }
}

/** Parse a single NDJSON line emitted by `agy -p ... --output-format stream-json`. */
export function parseAgyStreamLine(line) {
  if (typeof line !== 'string' || !line.trim()) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return { text: line + '\n' };
  }
  if (obj.event === 'init') {
    return { conversationId: obj.conversation_id || null };
  }
  if (obj.event === 'step_update' && obj.step_update) {
    const s = obj.step_update;
    return {
      conversationId: s.conversation_id || null,
      text: typeof s.text_delta === 'string' ? s.text_delta : ''
    };
  }
  if (obj.event === 'result' && obj.result) {
    const r = obj.result;
    return {
      conversationId: r.conversation_id || null,
      response: typeof r.response === 'string' ? r.response : '',
      error: r.status && r.status !== 'SUCCESS' ? (r.error || r.status) : ''
    };
  }
  return null;
}

function isCliConversation(conversationId) {
  if (!conversationId) return false;
  return fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', conversationId));
}

function runViaAgy({ agyBin, taskId, prompt, cwd, sessionId, model, dangerouslySkip = false, bus, approvals, tasks, retried = false }) {
  let effectiveSessionId = sessionId;
  let effectivePrompt = prompt;
  // shortcut: IDE conversations live in ~/.gemini/antigravity and cannot be resumed directly by agy; seed context into a CLI conversation
  if (effectiveSessionId && !isCliConversation(effectiveSessionId)) {
    const history = (readTranscriptMessages(effectiveSessionId) || []).slice(-6);
    const ctx = history.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n\n');
    effectivePrompt = ctx
      ? `[Continuing IDE conversation ${effectiveSessionId}]\n${ctx}\n\n[New message]\n${prompt}`
      : prompt;
    effectiveSessionId = '';
  }

  const args = ['-p', effectivePrompt, '--output-format', 'stream-json'];
  if (effectiveSessionId) {
    if (!/^[a-zA-Z0-9_-]+$/.test(effectiveSessionId)) throw new Error('Invalid session ID');
    args.push('--conversation', effectiveSessionId);
  }
  if (model) args.push('--model', model);
  if (dangerouslySkip) args.push('--dangerously-skip-permissions');

  const child = spawn(agyBin, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const task = { id: taskId, target: 'antigravity', cwd, sessionId: effectiveSessionId || null, stop: () => child.kill() };
  tasks.set(taskId, task);

  let buf = '';
  let stderr = '';
  let streamedAny = false;
  let fullText = '';
  let pendingResponse = '';
  let resultError = '';

  const handleLine = (line) => {
    const parsed = parseAgyStreamLine(line);
    if (!parsed) return;
    if (parsed.conversationId) task.sessionId = parsed.conversationId;
    if (parsed.text) {
      streamedAny = true;
      fullText += parsed.text;
      bus.emit('chunk', { taskId, target: 'antigravity', sessionId: task.sessionId, text: parsed.text });
    }
    if (parsed.response && !streamedAny) {
      pendingResponse = parsed.response;
    }
    if (parsed.error) resultError = parsed.error;
  };

  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) handleLine(line);
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderr += text;
    if (!/(conversation\s+"[^"]+"\s+not found|trajectory not found)/i.test(text)) {
      bus.emit('chunk', { taskId, target: 'antigravity', sessionId: task.sessionId, text, stream: 'stderr' });
    }
  });

  child.on('error', (err) => {
    tasks.delete(taskId);
    bus.emit('task_done', { taskId, target: 'antigravity', sessionId: task.sessionId, code: -1, error: err.message });
  });

  child.on('close', async (code) => {
    if (buf.trim()) handleLine(buf);
    tasks.delete(taskId);
    if (!retried && effectiveSessionId && !streamedAny && /not found/i.test(resultError || stderr)) {
      const history = (readTranscriptMessages(effectiveSessionId) || []).slice(-6);
      const ctx = history.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n\n');
      const seededPrompt = ctx
        ? `[Continuing IDE conversation ${effectiveSessionId}]\n${ctx}\n\n[New message]\n${prompt}`
        : prompt;
      runViaAgy({ agyBin, taskId, prompt: seededPrompt, cwd, sessionId: '', model, dangerouslySkip, bus, approvals, tasks, retried: true });
      return;
    }
    const permMatch = /permission that headless mode cannot prompt for/i.test(fullText + pendingResponse + stderr);
    if (!dangerouslySkip && approvals && task.sessionId && permMatch) {
      const { approved } = await approvals.request({
        target: 'antigravity',
        kind: 'tool',
        title: 'Allow Antigravity tool execution',
        detail: (pendingResponse || stderr).trim()
      });
      if (approved) {
        bus.emit('chunk', { taskId, target: 'antigravity', sessionId: task.sessionId, text: '\n[Approved; resuming...]\n' });
        runViaAgy({
          agyBin,
          taskId,
          prompt: 'Approved. Proceed with the requested tool call.',
          cwd,
          sessionId: task.sessionId,
          model,
          dangerouslySkip: true,
          bus,
          approvals,
          tasks,
          retried: true
        });
        return;
      }
    }
    if (pendingResponse && !streamedAny) {
      bus.emit('chunk', { taskId, target: 'antigravity', sessionId: task.sessionId, text: pendingResponse });
    }
    bus.emit('task_done', {
      taskId,
      target: 'antigravity',
      sessionId: task.sessionId,
      code,
      error: resultError || (code !== 0 ? stderr.trim() : undefined)
    });
  });
}

async function resolveProjectContext(sessionId) {
  if (sessionId) {
    try {
      const got = await callConversationService('GetConversation', { conversationId: sessionId });
      if (got.metadata?.projectId) {
        return { projectId: got.metadata.projectId, environmentId: got.metadata.environmentId || '' };
      }
    } catch {}
  }
  if (config.projectId) return { projectId: config.projectId, environmentId: '' };
  try {
    const list = await callConversationService('ListConversations', { pageSize: 5, includeArchived: false });
    const withProj = (list.conversations || []).find((c) => c.metadata?.projectId);
    if (withProj) {
      return { projectId: withProj.metadata.projectId, environmentId: withProj.metadata.environmentId || '' };
    }
  } catch {}
  return { projectId: '', environmentId: '' };
}

/** Run an Antigravity prompt, continuing in-place via `agy --conversation` when available. */
export async function runPrompt({ taskId, prompt, cwd, sessionId, title, model, bus, approvals, tasks }) {
  const agyBin = resolveAgyBin();
  if (agyBin) {
    runViaAgy({ agyBin, taskId, prompt, cwd, sessionId, model, bus, approvals, tasks });
    return;
  }

  let stopped = false;
  tasks.set(taskId, {
    id: taskId,
    target: 'antigravity',
    // shortcut: stops status polling because ConversationService exposes Create/List/Get/Update/Delete without Cancel
    stop: () => {
      stopped = true;
      tasks.delete(taskId);
      bus.emit('chunk', { taskId, target: 'antigravity', text: '\n[Stopped polling Antigravity conversation]\n' });
      bus.emit('task_done', { taskId, target: 'antigravity', code: 0 });
    }
  });

  try {
    const { projectId, environmentId } = await resolveProjectContext(sessionId);
    let fullPrompt = prompt;
    // shortcut: fallback when agy CLI is not installed; ConversationService has no SendMessage RPC
    if (sessionId) {
      bus.emit('chunk', {
        taskId,
        target: 'antigravity',
        text: '[Note: install `agy` CLI for in-place conversation continuation; using context fallback]\n\n'
      });
      const history = (readTranscriptMessages(sessionId) || []).slice(-4);
      if (history.length) {
        const ctx = history.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`).join('\n\n');
        fullPrompt = `[Context from previous conversation ${sessionId}]\n${ctx}\n\n[New request]\n${prompt}`;
      }
    }

    const created = await callConversationService('CreateConversation', {
      ...(projectId ? { projectId } : {}),
      ...(projectId && environmentId ? { environmentId } : {}),
      ...(title ? { title } : {}),
      model: model || 'flash',
      prompt: [{ text: fullPrompt }]
    });
    const conv = created.conversation;
    if (!conv?.id) throw new Error('Antigravity returned no conversation ID');

    let emittedAssistantCount = 0;
    const emitNewReplies = () => {
      const msgs = (readTranscriptMessages(conv.id) || []).filter((m) => m.role === 'assistant');
      while (emittedAssistantCount < msgs.length) {
        const text = msgs[emittedAssistantCount++].text;
        bus.emit('chunk', {
          taskId,
          target: 'antigravity',
          sessionId: conv.id,
          text: (emittedAssistantCount > 1 ? '\n\n' : '') + text
        });
      }
    };

    let lastState = null;
    while (!stopped) {
      await new Promise((r) => setTimeout(r, 1500));
      if (stopped) break;
      const got = await callConversationService('GetConversation', { conversationId: conv.id });
      lastState = got.state || {};
      emitNewReplies();
      if (lastState.runState && lastState.runState !== 'RUN_STATE_RUNNING') {
        break;
      }
    }

    if (!stopped) {
      emitNewReplies();
      if (emittedAssistantCount === 0) {
        const fallback = lastState?.summary ? `Summary: ${lastState.summary}` : `Started conversation ${conv.id} (${lastState?.runState || 'done'})`;
        bus.emit('chunk', { taskId, target: 'antigravity', sessionId: conv.id, text: fallback });
      }
      tasks.delete(taskId);
      bus.emit('task_done', { taskId, target: 'antigravity', sessionId: conv.id, code: 0 });
    }
  } catch (err) {
    if (!stopped) {
      tasks.delete(taskId);
      bus.emit('task_done', { taskId, target: 'antigravity', code: -1, error: err.message });
    }
  }
}
