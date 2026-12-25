// lib/worker-client.js — thin wrapper around lib/ipc for server.js to talk to pty-worker.
//
// Usage:
//   const wc = require('./lib/worker-client');
//   const w = wc.create();
//   await w.connect('\\\\.\\pipe\\web-terminal-pty');
//   const { sessions } = await w.rpc('listSessions');
//   w.on('sessionCreated', (params) => { ... });
//   w.onExit(() => process.exit(1));

const { EventEmitter } = require('events');
const ipc = require('./ipc');

class WorkerClient extends EventEmitter {
  constructor() {
    super();
    this._client = null;
    this._nextId = 1;
    this._pending = new Map(); // id -> { resolve, reject, timer }
    this._connected = false;
    // The WORKER_VERSION the LIVE worker reported at handshake. The worker has always
    // sent it in the ping reply and the reply was thrown away, which made "did the hot
    // reload leave an old worker behind?" unanswerable from outside the box — the one
    // question a hot reload creates. Answering it took process start times cross-checked
    // against git reflog (#185). It is null whenever there is no worker attached, so it
    // can never name a version for a worker that has gone.
    this._workerVersion = null;
    // Which worker process this is ({ pid, startedAt }), from the same ping reply (#406):
    // the restart hold records it, so a NEW worker reads as a restart even when no
    // session is left to notice. Null on a worker older than the field.
    this._workerIdentity = null;
    this._exitHandlers = [];
    this._defaultTimeoutMs = 30000;
    // Per-session PTY_OUT listeners: Map<sessionId, Set<handler(Buffer)>>
    this._ptyOutHandlers = new Map();
    // Issue #11: cache of pre-computed 16-byte UUID buffers per session id
    // so sendPtyIn (per-keystroke on the web-side) skips the hex parse +
    // Buffer alloc on every call. Populated lazily on first sendPtyIn for
    // a given session id.
    this._idBytesCache = new Map();
  }

  /**
   * Connect to the worker. Retries until connected or attempts exhausted.
   * Resolves when the first ping succeeds, rejects otherwise.
   */
  async connect(pipePath, opts = {}) {
    const maxAttempts = opts.maxAttempts ?? 30;
    const delayMs = opts.delayMs ?? 200;
    let lastErr;
    for (let i = 0; i < maxAttempts; i++) {
      try {
        await this._tryConnect(pipePath);
        const pong = await this.rpc('ping', {}, 3000);
        if (pong && pong.ok) {
          this._connected = true;
          this._workerVersion = typeof pong.version === 'string' ? pong.version : null;
          this._workerIdentity = Number.isFinite(pong.startedAt) ? { pid: Number.isFinite(pong.pid) ? pong.pid : null, startedAt: pong.startedAt } : null;
          return;
        }
        // A ping that RESOLVES but is not ok was the one path that neither closed nor
        // dropped the client: the next attempt overwrote `_client` while the first
        // stayed open and wired, so when that orphan eventually closed, its handler
        // cleared `_connected`/`_workerVersion` on a healthy connection and fired the
        // exit handlers — which end in process.exit(1). Tear it down like the catch does.
        try { if (this._client) this._client.close(); } catch { /* already gone */ }
        this._client = null;
      } catch (e) {
        lastErr = e;
        try { if (this._client) this._client.close(); } catch {}
        this._client = null;
      }
      await new Promise(r => setTimeout(r, delayMs));
    }
    throw new Error(`worker-client: failed to connect to ${pipePath}: ${lastErr?.message || 'unknown'}`);
  }

  _tryConnect(pipePath) {
    return new Promise((resolve, reject) => {
      const client = ipc.createClient(pipePath, { retry: false });
      client.connected().then(() => {
        this._client = client;
        this._wireClient(client);
        resolve();
      }).catch(reject);
    });
  }

  _wireClient(client) {
    client.on('frame', (frame) => {
      if (frame.type === ipc.TYPE_JSON) {
        let msg;
        try { msg = JSON.parse(frame.payload.toString('utf8')); } catch { return; }
        if (msg.id != null) {
          const pending = this._pending.get(msg.id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this._pending.delete(msg.id);
          if (msg.error) pending.reject(new Error(msg.error));
          else pending.resolve(msg.result);
        } else if (msg.event) {
          // Emit the worker-pushed event
          this.emit(msg.event, msg.params || {});
        }
      } else if (frame.type === ipc.TYPE_PTY_OUT) {
        // Route binary PTY output to per-session handlers.
        let parsed;
        try { parsed = ipc.parsePtyFrame(frame); } catch { return; }
        const handlers = this._ptyOutHandlers.get(parsed.sessionId);
        if (handlers) {
          for (const h of handlers) {
            try { h(parsed.data); } catch {}
          }
        }
        // Also re-emit raw frame for any low-level listener.
        this.emit('frame', frame);
      } else {
        // Other binary frame types — re-emit raw for low-level use.
        this.emit('frame', frame);
      }
    });
    client.on('close', () => {
      // #926 - a client connect() gave up on (its ping timed out) closes late, when a newer one may be
      // in use: that says nothing about the worker, and the exit handlers end the server.
      if (this._client !== client) return;
      const wasConnected = this._connected;
      this._connected = false;
      this._workerVersion = null;
      this._workerIdentity = null;
      // Reject all pending RPCs
      for (const [, pending] of this._pending) {
        clearTimeout(pending.timer);
        try { pending.reject(new Error(wasConnected ? 'worker disconnected' : 'the worker closed the connection - it may already have a client')); } catch {}
      }
      this._pending.clear();
      // Refused before connect() finished (#581): its own retry loop decides, not the exit handlers.
      if (!wasConnected) return;
      for (const h of this._exitHandlers) {
        try { h(); } catch {}
      }
      this.emit('close');
    });
    client.on('error', (err) => {
      // A socket error is always followed by 'close', which is what the server acts on. With nobody
      // listening, emitting it would crash the process first (EPIPE from a refusing worker, #581).
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
  }

  /** Send an RPC request, returns a Promise<result>. */
  rpc(method, params = {}, timeoutMs) {
    if (!this._client) return Promise.reject(new Error('worker-client: not connected'));
    const id = this._nextId++;
    const to = timeoutMs ?? this._defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`RPC ${method} timed out after ${to}ms`));
      }, to);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._client.send(ipc.encodeJson({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(e);
      }
    });
  }

  /** Subscribe to worker-pushed events (sessionCreated, sessionExited, statusChanged). */
  // on() is inherited from EventEmitter — added here for documentation only.

  /** Register a callback invoked when the worker disconnects. */
  onExit(handler) {
    this._exitHandlers.push(handler);
  }

  /** Send a raw binary frame (for PTY_IN/PTY_OUT in Phase 4). */
  sendFrame(buf) {
    if (!this._client) return false;
    return this._client.send(buf);
  }

  /**
   * Register a handler to receive PTY_OUT bytes for a single session id.
   * Returns a dispose function that unregisters the handler.
   */
  onPtyOut(sessionId, handler) {
    let set = this._ptyOutHandlers.get(sessionId);
    if (!set) { set = new Set(); this._ptyOutHandlers.set(sessionId, set); }
    set.add(handler);
    return () => {
      const cur = this._ptyOutHandlers.get(sessionId);
      if (!cur) return;
      cur.delete(handler);
      if (cur.size === 0) this._ptyOutHandlers.delete(sessionId);
    };
  }

  /** Remove all PTY_OUT handlers for a given session id. */
  offPtyOut(sessionId) {
    this._ptyOutHandlers.delete(sessionId);
  }

  /** Send a PTY_IN binary frame (keystrokes) to the worker for the given session. */
  sendPtyIn(sessionId, data) {
    if (!this._client) return false;
    // Issue #11: reuse a cached 16-byte idBytes buffer when possible. Fall
    // back to the (slightly slower) uuid-parsing path on the first call for
    // a given session or if the id isn't a valid UUID — encodePtyIn will
    // throw in that case, which bubbles up to the caller exactly as before.
    let idBytes = this._idBytesCache.get(sessionId);
    if (!idBytes) {
      try {
        idBytes = ipc.uuidToBytes(sessionId);
      } catch {
        // Malformed id — defer to encodePtyIn which will throw the same way
        // the original code did.
        return this._client.send(ipc.encodePtyIn(sessionId, data));
      }
      if (idBytes.length !== 16) {
        // Not a valid UUID shape — behave like encodePtyIn (which would have
        // emitted a short/long uuid buffer and produced a malformed frame).
        // Fall back to the legacy path so any error surfaces identically.
        return this._client.send(ipc.encodePtyIn(sessionId, data));
      }
      this._idBytesCache.set(sessionId, idBytes);
    }
    return this._client.send(ipc.encodePtyInFromBytes(idBytes, data));
  }

  /** Drop a cached idBytes entry (call when a session is detached / ended). */
  forgetSession(sessionId) {
    this._idBytesCache.delete(sessionId);
    this._ptyOutHandlers.delete(sessionId);
  }

  close() {
    if (this._client) {
      try { this._client.close(); } catch {}
      this._client = null;
    }
    this._connected = false;
    this._workerVersion = null;
    this._workerIdentity = null;
  }

  isConnected() { return this._connected; }

  /** WORKER_VERSION reported by the attached worker, or null when none is attached. */
  workerVersion() { return this._workerVersion; }

  /** { pid, startedAt } of the attached worker, or null (none attached, or an older worker). */
  workerIdentity() { return this._workerIdentity; }
}

function create() {
  return new WorkerClient();
}

module.exports = { create, WorkerClient };
