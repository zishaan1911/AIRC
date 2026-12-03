import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const config = {
  address: process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  projectId: process.env.ANTIGRAVITY_PROJECT_ID || ''
};

export function isAntigravityConfigured() {
  return Boolean(config.address && config.csrfToken);
}

export function setAntigravityConfig({ address, csrfToken, projectId }) {
  if (typeof address === 'string') config.address = address.trim().replace(/^https?:\/\//, '');
  if (typeof csrfToken === 'string') config.csrfToken = csrfToken.trim();
  if (typeof projectId === 'string') config.projectId = projectId.trim();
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

function cleanUserText(raw) {
  const match = String(raw || '').match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (match ? match[1] : String(raw || '')).trim();
}

function readTranscriptMessages(conversationId) {
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  const transcriptPath = path.join(appData, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) return null;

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
  const fromFile = readTranscriptMessages(conversationId);
  if (fromFile) return fromFile;

  if (!isAntigravityConfigured()) return [];
  const got = await callConversationService('GetConversation', { conversationId });
  const summary = got.state?.summary;
  return summary ? [{ role: 'assistant', text: summary, timestamp: got.state?.updateTime || '' }] : [];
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

/** Create an Antigravity conversation with workspace context and stream transcript replies. */
export async function runPrompt({ taskId, prompt, sessionId, title, model, bus, tasks }) {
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
    // shortcut: Antigravity ConversationService exposes CreateConversation without SendMessage; inherits projectId + recent transcript context
    if (sessionId) {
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
