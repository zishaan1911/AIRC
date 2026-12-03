import crypto from 'node:crypto';

/** Server-Sent Events broadcaster with keepalive pings. */
export function createEventBus() {
  const clients = new Set();

  return {
    subscribe(res) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      });
      res.write(': connected\n\n');
      const timer = setInterval(() => res.write(': ping\n\n'), 25_000);
      timer.unref();
      const client = { res, timer };
      clients.add(client);
      res.on('close', () => {
        clearInterval(timer);
        clients.delete(client);
      });
    },
    emit(event, data) {
      const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const client of clients) {
        client.res.write(payload);
      }
    },
    closeAll() {
      for (const client of clients) {
        clearInterval(client.timer);
        client.res.end();
      }
      clients.clear();
    }
  };
}

/** Remote approval queue backed by SSE notifications and timeout auto-reject. */
export function createApprovalQueue(bus) {
  const pending = new Map();

  return {
    request({ target, kind, title, detail, timeoutMs = 5 * 60_000 }) {
      const id = crypto.randomUUID();
      const item = {
        id,
        target,
        kind,
        title,
        detail: String(detail || ''),
        createdAt: new Date().toISOString(),
        status: 'pending'
      };
      return new Promise((resolvePromise) => {
        const timer = setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          bus.emit('approval_resolved', { id, approved: false, reason: 'timeout' });
          resolvePromise({ approved: false, note: 'Timed out' });
        }, timeoutMs);
        timer.unref();

        pending.set(id, { item, resolve: resolvePromise, timer });
        bus.emit('approval', item);
      });
    },
    resolve(id, approved, note = '') {
      const entry = pending.get(id);
      if (!entry) return false;
      clearTimeout(entry.timer);
      pending.delete(id);
      bus.emit('approval_resolved', { id, approved: Boolean(approved), note });
      entry.resolve({ approved: Boolean(approved), note });
      return true;
    },
    list() {
      return Array.from(pending.values(), (entry) => entry.item);
    }
  };
}
