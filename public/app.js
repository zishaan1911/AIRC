const $ = (id) => document.getElementById(id);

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
  const saved = (localStorage.getItem('airc_bridge_url') || '').replace(/\/+$/, '');
  return saved || (isLocalHost ? '' : '');
}

const state = {
  bridgeUrl: readInitialBridge(),
  sessionToken: localStorage.getItem('airc_session_token') || '',
  target: 'claude',
  roots: [],
  activeTaskId: null,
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

function appendLog(text) {
  const out = $('output');
  out.textContent += text;
  out.scrollTop = out.scrollHeight;
}

function renderApprovals(items) {
  const box = $('approvals-box');
  const list = $('approvals-list');
  list.replaceChildren();
  box.hidden = items.length === 0;
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'approval-item';
    const title = document.createElement('strong');
    title.textContent = `[${item.target}] ${item.title}`;
    const detail = document.createElement('pre');
    detail.textContent = item.detail;
    const actions = document.createElement('div');
    actions.className = 'row';
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'btn primary';
    yes.textContent = 'Approve';
    yes.onclick = () => api(`/api/approvals/${item.id}`, { method: 'POST', body: { approved: true } });
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'btn danger';
    no.textContent = 'Reject';
    no.onclick = () => api(`/api/approvals/${item.id}`, { method: 'POST', body: { approved: false } });
    actions.append(yes, no);
    card.append(title, detail, actions);
    list.append(card);
  }
}

async function refreshApprovals() {
  const s = await api('/api/state');
  renderApprovals(s.pendingApprovals || []);
}

async function loadSessions() {
  const cwd = $('cwd-select').value;
  const sel = $('session-select');
  sel.replaceChildren();
  const optNew = document.createElement('option');
  optNew.value = '';
  optNew.textContent = 'New session';
  sel.append(optNew);
  try {
    const { sessions } = await api(`/api/sessions?target=${encodeURIComponent(state.target)}&cwd=${encodeURIComponent(cwd)}`);
    for (const s of sessions) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.title || s.id;
      sel.append(opt);
    }
  } catch (err) {
    appendLog(`[sessions] ${err.message}\n`);
  }
}

function handleSseEvent(event, dataStr) {
  if (!dataStr) return;
  const d = JSON.parse(dataStr);
  if (event === 'chunk') appendLog(d.text || '');
  else if (event === 'task_done') {
    if (d.taskId === state.activeTaskId) {
      state.activeTaskId = null;
      $('stop-btn').hidden = true;
    }
    if (d.error) appendLog(`\n[error: ${d.error}]\n`);
    else appendLog(`\n[done: code ${d.code ?? 0}]\n`);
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
    $('bridge-status').textContent = `Cannot reach bridge (${err.message}). Make sure Tailscale is ON on this device and AIRC Bridge is running on your PC.`;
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
    $('ag-config-box').hidden = !(state.target === 'antigravity' && !state.antigravityConfigured);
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

document.querySelectorAll('.pill[data-target]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.pill[data-target]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.target = btn.dataset.target;
    $('ag-config-box').hidden = !(state.target === 'antigravity' && !state.antigravityConfigured);
    void loadSessions();
  });
});

$('cwd-select').addEventListener('change', () => void loadSessions());
$('refresh-sessions').addEventListener('click', () => void loadSessions());
$('clear-log').addEventListener('click', () => { $('output').textContent = ''; });

$('prompt-input').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    $('prompt-form').requestSubmit();
  }
});

$('prompt-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const prompt = $('prompt-input').value.trim();
  if (!prompt) return;
  appendLog(`\n> [${state.target}] ${prompt}\n`);
  $('prompt-input').value = '';
  const { taskId } = await api('/api/prompt', {
    method: 'POST',
    body: {
      target: state.target,
      prompt,
      cwd: $('cwd-select').value,
      sessionId: $('session-select').value || undefined,
      requireApproval: $('prompt-approval').checked
    }
  });
  state.activeTaskId = taskId;
  $('stop-btn').hidden = false;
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
  appendLog(`\n$ ${command}\n`);
  const { taskId } = await api('/api/terminal', {
    method: 'POST',
    body: { command, cwd: $('cwd-select').value, requireApproval: $('term-approval').checked }
  });
  state.activeTaskId = taskId;
  $('stop-btn').hidden = false;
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

void bootApp();
