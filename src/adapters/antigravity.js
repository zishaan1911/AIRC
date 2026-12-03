import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const config = {
  address: process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || ''
};

export function isAntigravityConfigured() {
  return Boolean(config.address && config.csrfToken);
}

export function setAntigravityConfig({ address, csrfToken }) {
  if (typeof address === 'string') config.address = address.trim().replace(/^https?:\/\//, '');
  if (typeof csrfToken === 'string') config.csrfToken = csrfToken.trim();
  return isAntigravityConfigured();
}

async function callConversationService(method, body) {
  if (!isAntigravityConfigured()) {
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

export async function listSessions() {
  if (!isAntigravityConfigured()) return [];
  const data = await callConversationService('ListConversations', { pageSize: 20, includeArchived: false });
  return (data.conversations || []).map((c) => ({
    id: c.id,
    title: c.annotations?.title || c.state?.summary || c.id,
    runState: c.state?.runState || 'RUN_STATE_IDLE',
    updatedAt: c.state?.updateTime || c.metadata?.createTime || ''
  }));
}

/** Read user and assistant messages from Antigravity's local transcript.jsonl or GetConversation. */
export async function getSessionMessages(conversationId) {
  if (typeof conversationId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
    throw new Error('Invalid session ID');
  }
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  const transcriptPath = path.join(appData, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');

  if (fs.existsSync(transcriptPath)) {
    const messages = [];
    for (const line of fs.readFileSync(transcriptPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.source === 'USER' && typeof obj.content === 'string' && obj.content.trim()) {
          messages.push({ role: 'user', text: obj.content.trim(), timestamp: obj.created_at || '' });
        } else if (
          obj.source === 'MODEL' &&
          obj.type !== 'GENERIC' &&
          typeof obj.content === 'string' &&
          obj.content.trim()
        ) {
          messages.push({ role: 'assistant', text: obj.content.trim(), timestamp: obj.created_at || '' });
        }
      } catch {}
    }
    return messages.slice(-100);
  }

  if (!isAntigravityConfigured()) return [];
  const got = await callConversationService('GetConversation', { conversationId });
  const summary = got.state?.summary;
  return summary ? [{ role: 'assistant', text: summary, timestamp: got.state?.updateTime || '' }] : [];
}

/** Create an Antigravity conversation with a prompt and poll runState until idle. */
export async function runPrompt({ taskId, prompt, title, model, bus, tasks }) {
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
    const created = await callConversationService('CreateConversation', {
      ...(title ? { title } : {}),
      model: model || 'flash',
      prompt: [{ text: prompt }]
    });
    const conv = created.conversation;
    if (!conv?.id) throw new Error('Antigravity returned no conversation ID');

    bus.emit('chunk', {
      taskId,
      target: 'antigravity',
      sessionId: conv.id,
      text: `Started Antigravity conversation ${conv.id}\n`
    });

    let lastSummary = '';
    while (!stopped) {
      await new Promise((r) => setTimeout(r, 2000));
      if (stopped) break;
      const got = await callConversationService('GetConversation', { conversationId: conv.id });
      const state = got.state || {};
      if (state.summary && state.summary !== lastSummary) {
        lastSummary = state.summary;
        bus.emit('chunk', { taskId, target: 'antigravity', sessionId: conv.id, text: `Summary: ${lastSummary}\n` });
      }
      if (state.runState && state.runState !== 'RUN_STATE_RUNNING') {
        bus.emit('chunk', { taskId, target: 'antigravity', sessionId: conv.id, text: `State: ${state.runState}\n` });
        break;
      }
    }
    if (!stopped) {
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
