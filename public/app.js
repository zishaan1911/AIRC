const $ = (id) => document.getElementById(id);

const state = {
  target: 'claude',
  roots: [],
  activeTaskId: null,
  antigravityConfigured: false,
  es: null
};

async function api(path, opts = {}) {
  const headers = { 'X-Requested-With': 'airc', ...(opts.headers || {}) };
  if (opts.body && typeof opts.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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

function connectEvents() {
  if (state.es) state.es.close();
  const es = new EventSource('/api/events');
  state.es = es;
  es.onopen = () => $('sse-dot').classList.add('ok');
  es.onerror = () => $('sse-dot').classList.remove('ok');
  es.addEventListener('chunk', (e) => {
    const d = JSON.parse(e.data);
    appendLog(d.text || '');
  });
  es.addEventListener('task_done', (e) => {
    const d = JSON.parse(e.data);
    if (d.taskId === state.activeTaskId) {
      state.activeTaskId = null;
      $('stop-btn').hidden = true;
    }
    if (d.error) appendLog(`\n[error: ${d.error}]\n`);
    else appendLog(`\n[done: code ${d.code ?? 0}]\n`);
  });
  es.addEventListener('approval', () => void refreshApprovals());
  es.addEventListener('approval_resolved', () => void refreshApprovals());
}

async function bootApp() {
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
  } catch {
    $('login-view').hidden = false;
    $('app-view').hidden = true;
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').hidden = true;
  try {
    await api('/api/login', { method: 'POST', body: { token: $('token-input').value } });
    $('token-input').value = '';
    await bootApp();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').hidden = false;
  }
});

$('logout-btn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  if (state.es) state.es.close();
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
