const $ = (id) => document.getElementById(id);

const TARGET_LABELS = {
  claude: 'Claude Code',
  'claude-cursor': 'Claude in Cursor',
  cursor: 'Cursor IDE',
  antigravity: 'Antigravity'
};
const isLocalHost = ['localhost', '127.0.0.1'].includes(location.hostname);

function readInitialBridge() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const fromHash = hash.get('bridge');
  if (fromHash) {
    const clean = fromHash.replace(/\/+$/, '');
    localStorage.setItem('airc_bridge_url', clean);
    history.replaceState(null, '', location.pathname + location.search);
    return clean;
  }
  return (localStorage.getItem('airc_bridge_url') || '').replace(/\/+$/, '');
}

function readInitialTarget() {
  const saved = localStorage.getItem('airc_target') || '';
  return TARGET_LABELS[saved] ? saved : 'claude';
}

function applyTheme(theme) {
  const resolved = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = resolved;
  const meta = $('theme-color-meta');
  if (meta) meta.setAttribute('content', resolved === 'light' ? '#f5f5f7' : '#000000');
}

function initTheme() {
  const saved = localStorage.getItem('airc_theme');
  if (saved === 'light' || saved === 'dark') {
    applyTheme(saved);
  } else {
    applyTheme(window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  }
}

const state = {
  bridgeUrl: readInitialBridge(),
  sessionToken: localStorage.getItem('airc_session_token') || '',
  target: readInitialTarget(),
  sessionId: '',
  roots: [],
  activeTaskId: null,
  streamingMsg: null,
  antigravityConfigured: false,
  sseAbort: null
};

function apiUrl(path) {
  return `${state.bridgeUrl}${path}`;
}

async function api(path, opts = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = { ...(opts.headers || {}) };
  if (method !== 'GET' && method !== 'HEAD') headers['X-Requested-With'] = 'airc';
  if (state.sessionToken) headers.Authorization = `Bearer ${state.sessionToken}`;
  if (opts.body && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(apiUrl(path), {
    ...opts,
    method,
    headers,
    credentials: state.bridgeUrl ? 'omit' : 'same-origin'
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

function appendInline(parent, text) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const code = document.createElement('code');
      code.textContent = part.slice(1, -1);
      parent.append(code);
    } else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = part.slice(2, -2);
      parent.append(strong);
    } else {
      parent.append(document.createTextNode(part));
    }
  }
}

function renderTextSegment(container, text) {
  let ul = null;
  const flushList = () => { ul = null; };
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      flushList();
      const h = document.createElement(heading[1].length === 1 ? 'h3' : 'h4');
      appendInline(h, heading[2]);
      container.append(h);
      continue;
    }
    const bullet = trimmed.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      if (!ul) {
        ul = document.createElement('ul');
        container.append(ul);
      }
      const li = document.createElement('li');
      appendInline(li, bullet[1]);
      ul.append(li);
      continue;
    }
    flushList();
    const p = document.createElement('p');
    appendInline(p, line);
    container.append(p);
  }
}

/** Safe DOM-only Markdown renderer (no innerHTML). */
function renderMarkdown(container, text) {
  container.replaceChildren();
  const segments = String(text || '').split(/(```[a-zA-Z0-9_-]*\n[\s\S]*?```)/g);
  for (const seg of segments) {
    if (!seg) continue;
    if (seg.startsWith('```') && seg.endsWith('```')) {
      const nl = seg.indexOf('\n');
      const lang = nl > 3 ? seg.slice(3, nl).trim() : 'code';
      const codeText = nl > 0 ? seg.slice(nl + 1, -3) : seg.slice(3, -3);
      const wrap = document.createElement('div');
      wrap.className = 'code-block';
      const head = document.createElement('div');
      head.className = 'code-head';
      const langEl = document.createElement('span');
      langEl.textContent = lang || 'code';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.textContent = 'Copy';
      copyBtn.onclick = async () => {
        await navigator.clipboard?.writeText(codeText);
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      };
      head.append(langEl, copyBtn);
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeText;
      pre.append(code);
      wrap.append(head, pre);
      container.append(wrap);
    } else {
      renderTextSegment(container, seg);
    }
  }
}

function isNearBottom(feed) {
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 96;
}

function updateScrollBtn() {
  const feed = $('chat-feed');
  const btn = $('scroll-bottom-btn');
  if (!btn) return;
  const hasMsgs = feed.querySelector('.msg') !== null;
  btn.hidden = !hasMsgs || isNearBottom(feed);
}

function scrollFeed(force = false) {
  const feed = $('chat-feed');
  if (force || isNearBottom(feed)) {
    feed.scrollTop = feed.scrollHeight;
  }
  updateScrollBtn();
}

function clearChat(title = 'New conversation') {
  state.sessionId = '';
  state.streamingMsg = null;
  $('chat-title').textContent = title;
  const feed = $('chat-feed');
  for (const el of Array.from(feed.querySelectorAll('.msg'))) el.remove();
  $('empty-state').hidden = false;
  document.querySelectorAll('.session-item').forEach((b) => b.classList.remove('active'));
}

function appendMessage(role, text, { streaming = false, label = '' } = {}) {
  $('empty-state').hidden = true;
  const wrap = document.createElement('article');
  wrap.className = `msg ${role}${streaming ? ' streaming' : ''}`;
  if (role === 'assistant') {
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    meta.textContent = label || TARGET_LABELS[state.target] || state.target;
    wrap.append(meta);
  }
  const body = document.createElement('div');
  body.className = 'msg-body';
  if (role === 'user') body.textContent = text;
  else renderMarkdown(body, text);
  wrap.append(body);
  $('chat-feed').append(wrap);
  scrollFeed(role === 'user');
  return { wrap, body, raw: text };
}

function setRunning(running, taskId = null) {
  state.activeTaskId = running ? taskId : null;
  $('stop-btn').hidden = !running;
  $('run-badge').hidden = !running;
}

function renderApprovals(items) {
  const box = $('approvals-box');
  const list = $('approvals-list');
  list.replaceChildren();
  box.hidden = items.length === 0;
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'approval-item';
    const head = document.createElement('div');
    head.className = 'approval-head';
    const title = document.createElement('strong');
    title.className = 'approval-title';
    title.textContent = `[${TARGET_LABELS[item.target] || item.target}] ${item.title}`;
    const actions = document.createElement('div');
    actions.className = 'approval-actions';
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'btn btn-allow';
    yes.textContent = 'Allow';
    yes.onclick = () => api(`/api/approvals/${item.id}`, { method: 'POST', body: { approved: true } });
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'btn btn-deny';
    no.textContent = 'Deny';
    no.onclick = () => api(`/api/approvals/${item.id}`, { method: 'POST', body: { approved: false } });
    actions.append(yes, no);
    head.append(title, actions);
    const detail = document.createElement('pre');
    detail.textContent = item.detail;
    card.append(head, detail);
    list.append(card);
  }
}

async function refreshApprovals() {
  const s = await api('/api/state');
  renderApprovals(s.pendingApprovals || []);
}

async function openSession(s) {
  state.sessionId = s.id;
  state.streamingMsg = null;
  $('chat-title').textContent = s.title || s.id;
  document.querySelectorAll('.session-item').forEach((b) => b.classList.toggle('active', b.dataset.id === s.id));
  toggleSidebar(false);

  const feed = $('chat-feed');
  for (const el of Array.from(feed.querySelectorAll('.msg'))) el.remove();
  $('empty-state').hidden = true;

  try {
    const cwd = $('cwd-select').value;
    const { messages } = await api(
      `/api/sessions/${encodeURIComponent(s.id)}/messages?target=${encodeURIComponent(state.target)}&cwd=${encodeURIComponent(cwd)}`
    );
    if (!messages.length) {
      appendMessage('assistant', `Resumed session \`${s.id}\`. Send a prompt to continue.`);
    } else {
      for (const m of messages) appendMessage(m.role === 'user' ? 'user' : 'assistant', m.text);
      scrollFeed(true);
    }
  } catch (err) {
    appendMessage('assistant', `Could not load history: ${err.message}`);
  }
}

async function loadSessions() {
  const cwd = $('cwd-select').value;
  const list = $('session-list');
  list.replaceChildren();
  try {
    const { sessions } = await api(`/api/sessions?target=${encodeURIComponent(state.target)}&cwd=${encodeURIComponent(cwd)}`);
    if (!sessions.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = 'No conversations yet.';
      list.append(empty);
      return;
    }
    for (const s of sessions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `session-item${s.id === state.sessionId ? ' active' : ''}`;
      btn.dataset.id = s.id;
      btn.textContent = s.title || s.id;
      btn.title = s.title || s.id;
      btn.onclick = () => void openSession(s);
      list.append(btn);
    }
  } catch (err) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = err.message;
    list.append(p);
  }
}

function handleSseEvent(event, dataStr) {
  if (!dataStr) return;
  const d = JSON.parse(dataStr);
  if (event === 'chunk') {
    if (d.sessionId) state.sessionId = d.sessionId;
    if (!state.streamingMsg) {
      state.streamingMsg = appendMessage('assistant', d.text || '', {
        streaming: true,
        label: TARGET_LABELS[d.target] || d.target
      });
    } else {
      state.streamingMsg.raw += d.text || '';
      renderMarkdown(state.streamingMsg.body, state.streamingMsg.raw);
      scrollFeed();
    }
  } else if (event === 'task_done') {
    if (d.sessionId) state.sessionId = d.sessionId;
    if (state.streamingMsg) {
      if (d.error) {
        state.streamingMsg.raw += `\n\n**Error:** ${d.error}`;
        renderMarkdown(state.streamingMsg.body, state.streamingMsg.raw);
      }
      state.streamingMsg.wrap.classList.remove('streaming');
      state.streamingMsg = null;
    } else if (d.error) {
      appendMessage('assistant', `**Error:** ${d.error}`);
    }
    setRunning(false);
    void loadSessions();
  } else if (event === 'approval' || event === 'approval_resolved') {
    void refreshApprovals();
  }
}

function connectEvents() {
  if (state.sseAbort) state.sseAbort.abort();
  const controller = new AbortController();
  state.sseAbort = controller;

  const pump = async () => {
    while (!controller.signal.aborted) {
      try {
        const headers = state.sessionToken ? { Authorization: `Bearer ${state.sessionToken}` } : {};
        const res = await fetch(apiUrl('/api/events'), {
          headers,
          credentials: state.bridgeUrl ? 'omit' : 'same-origin',
          signal: controller.signal
        });
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
        $('sse-dot').classList.add('ok');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            let ev = 'message';
            let data = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) ev = line.slice(6).trim();
              else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
            }
            if (data) handleSseEvent(ev, data);
          }
        }
      } catch {
        $('sse-dot').classList.remove('ok');
        if (controller.signal.aborted) break;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  };
  void pump();
}

async function initGoogleSignIn() {
  $('google-signin-wrap').hidden = true;
  if (!state.bridgeUrl && !isLocalHost) {
    $('bridge-status').textContent = 'Enter your PC Tailscale URL (or open the link from AIRC Bridge on Windows).';
    return;
  }
  try {
    const cfg = await api('/api/auth-config');
    $('bridge-status').textContent = state.bridgeUrl ? `Connected to ${state.bridgeUrl}` : 'Connected to local bridge';
    if (!cfg.googleEnabled) return;
    $('google-signin-wrap').hidden = false;
    const render = () => {
      if (!window.google?.accounts?.id) return false;
      window.google.accounts.id.initialize({
        client_id: cfg.googleClientId,
        callback: async ({ credential }) => {
          $('login-error').hidden = true;
          try {
            const res = await api('/api/login/google', { method: 'POST', body: { credential } });
            if (res.sessionToken) {
              state.sessionToken = res.sessionToken;
              localStorage.setItem('airc_session_token', res.sessionToken);
            }
            await bootApp();
          } catch (err) {
            $('login-error').textContent = err.message;
            $('login-error').hidden = false;
          }
        }
      });
      $('google-btn').replaceChildren();
      window.google.accounts.id.renderButton($('google-btn'), { theme: 'filled_black', size: 'large', width: 280 });
      return true;
    };
    if (!render()) {
      const iv = setInterval(() => { if (render()) clearInterval(iv); }, 250);
      setTimeout(() => clearInterval(iv), 10_000);
    }
  } catch (err) {
    $('bridge-status').textContent = `Cannot reach bridge (${err.message}). Make sure AIRC Bridge is running on your PC.`;
  }
}

async function bootApp() {
  $('bridge-box').hidden = isLocalHost && !state.bridgeUrl;
  $('bridge-url').value = state.bridgeUrl;
  if (!state.bridgeUrl && !isLocalHost) {
    $('login-view').hidden = false;
    $('app-view').hidden = true;
    await initGoogleSignIn();
    return;
  }
  try {
    const s = await api('/api/state');
    $('login-view').hidden = true;
    $('app-view').hidden = false;
    state.roots = s.roots || [];
    state.antigravityConfigured = Boolean(s.antigravityConfigured);
    const cwdSel = $('cwd-select');
    cwdSel.replaceChildren();
    for (const root of state.roots) {
      const opt = document.createElement('option');
      opt.value = root;
      opt.textContent = root;
      cwdSel.append(opt);
    }
    syncTargetUi(state.target);
    renderApprovals(s.pendingApprovals || []);
    connectEvents();
    await loadSessions();
  } catch (err) {
    if (err.status === 401) {
      state.sessionToken = '';
      localStorage.removeItem('airc_session_token');
    }
    $('login-view').hidden = false;
    $('app-view').hidden = true;
    await initGoogleSignIn();
  }
}

function toggleSidebar(open) {
  $('sidebar').classList.toggle('open', open);
  $('sidebar-backdrop').hidden = !open;
}

function autoResizePrompt() {
  const ta = $('prompt-input');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
}

async function submitPrompt(promptText) {
  const prompt = promptText.trim();
  if (!prompt) return;
  appendMessage('user', prompt);
  state.streamingMsg = appendMessage('assistant', '', { streaming: true });
  $('prompt-input').value = '';
  autoResizePrompt();
  const { taskId } = await api('/api/prompt', {
    method: 'POST',
    body: {
      target: state.target,
      prompt,
      cwd: $('cwd-select').value,
      sessionId: state.sessionId || undefined,
      requireApproval: $('prompt-approval').checked
    }
  });
  setRunning(true, taskId);
}

$('connect-bridge').addEventListener('click', async () => {
  state.bridgeUrl = $('bridge-url').value.trim().replace(/\/+$/, '');
  localStorage.setItem('airc_bridge_url', state.bridgeUrl);
  await bootApp();
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').hidden = true;
  try {
    const res = await api('/api/login', { method: 'POST', body: { token: $('token-input').value } });
    if (res.sessionToken) {
      state.sessionToken = res.sessionToken;
      localStorage.setItem('airc_session_token', res.sessionToken);
    }
    $('token-input').value = '';
    await bootApp();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').hidden = false;
  }
});

$('logout-btn').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  state.sessionToken = '';
  localStorage.removeItem('airc_session_token');
  if (state.sseAbort) state.sseAbort.abort();
  await bootApp();
});

function syncTargetUi(target) {
  const label = TARGET_LABELS[target] || target;
  document.querySelectorAll('[data-target]').forEach((b) => b.classList.toggle('active', b.dataset.target === target));
  $('active-target-pill').textContent = label;
  $('prompt-input').placeholder = `Message ${label}…`;
  $('ag-live-bar').hidden = target !== 'antigravity';
  $('ag-config-box').hidden = !(target === 'antigravity' && !state.antigravityConfigured);
}

function selectTarget(target) {
  state.target = target;
  localStorage.setItem('airc_target', target);
  syncTargetUi(target);
  clearChat();
  toggleSidebar(false);
  void loadSessions();
}

document.querySelectorAll('[data-target]').forEach((btn) => {
  btn.addEventListener('click', () => selectTarget(btn.dataset.target));
});

document.querySelectorAll('.starter-chip[data-prompt]').forEach((btn) => {
  btn.addEventListener('click', () => void submitPrompt(btn.dataset.prompt));
});

$('new-chat-btn').addEventListener('click', () => {
  clearChat();
  toggleSidebar(false);
  $('prompt-input').focus();
});

$('header-new-chat').addEventListener('click', () => {
  clearChat();
  toggleSidebar(false);
  $('prompt-input').focus();
});

function setToolsOpen(open) {
  $('tools-drawer').hidden = !open;
  if (window.innerWidth <= 820) {
    $('sidebar-backdrop').hidden = !open && !$('sidebar').classList.contains('open');
  }
}

$('cwd-select').addEventListener('change', () => void loadSessions());
$('refresh-sessions').addEventListener('click', () => void loadSessions());
$('menu-btn').addEventListener('click', () => toggleSidebar(true));
$('close-sidebar').addEventListener('click', () => toggleSidebar(false));
$('sidebar-backdrop').addEventListener('click', () => {
  toggleSidebar(false);
  setToolsOpen(false);
});
$('open-tools-btn').addEventListener('click', () => {
  toggleSidebar(false);
  setToolsOpen($('tools-drawer').hidden);
});
$('header-tools-btn').addEventListener('click', () => setToolsOpen($('tools-drawer').hidden));
$('close-tools-btn').addEventListener('click', () => setToolsOpen(false));

$('prompt-input').addEventListener('input', autoResizePrompt);
$('prompt-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('prompt-form').requestSubmit();
  }
});

$('prompt-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await submitPrompt($('prompt-input').value);
});

$('stop-btn').addEventListener('click', async () => {
  if (!state.activeTaskId) return;
  await api(`/api/tasks/${state.activeTaskId}/stop`, { method: 'POST' });
});

$('ide-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cwd = $('cwd-select').value;
  const raw = $('ide-path').value.trim();
  const targetPath = raw ? (/^[a-zA-Z]:[\\/]|^\//.test(raw) ? raw : `${cwd}/${raw}`) : cwd;
  try {
    const res = await api('/api/ide/open', {
      method: 'POST',
      body: { ide: state.target === 'antigravity' ? 'antigravity' : 'cursor', path: targetPath, line: $('ide-line').value }
    });
    $('ide-status').textContent = res.message || 'Opened';
  } catch (err) {
    $('ide-status').textContent = err.message;
  }
});

$('term-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const command = $('term-cmd').value.trim();
  if (!command) return;
  setToolsOpen(false);
  appendMessage('user', `$ ${command}`);
  state.streamingMsg = appendMessage('assistant', '', { streaming: true, label: 'Terminal' });
  const { taskId } = await api('/api/terminal', {
    method: 'POST',
    body: { command, cwd: $('cwd-select').value, requireApproval: $('term-approval').checked }
  });
  setRunning(true, taskId);
});

$('ag-config-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await api('/api/antigravity/config', {
    method: 'POST',
    body: { address: $('ag-addr').value, csrfToken: $('ag-csrf').value }
  });
  state.antigravityConfigured = res.antigravityConfigured;
  $('ag-config-box').hidden = state.antigravityConfigured;
  await loadSessions();
});

$('theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('airc_theme', next);
  applyTheme(next);
});
$('chat-feed').addEventListener('scroll', updateScrollBtn, { passive: true });
$('scroll-bottom-btn').addEventListener('click', () => scrollFeed(true));

initTheme();
void bootApp();
