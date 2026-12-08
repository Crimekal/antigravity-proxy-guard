import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const POLL_MS = 2500;

function userDataCandidates() {
  const roaming = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const configured = process.env.ANTIGRAVITY_USER_DATA_DIR;
  return [...new Set([
    configured,
    join(roaming, 'Antigravity'),
    join(roaming, 'Google', 'Antigravity'),
    join(local, 'Antigravity', 'User Data'),
  ].filter(Boolean))];
}

function readDevToolsActivePort() {
  for (const userDataDir of userDataCandidates()) {
    const file = join(userDataDir, 'DevToolsActivePort');
    if (!existsSync(file)) continue;
    try {
      const [portLine, browserPath] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
      const port = Number(portLine);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, userDataDir, browserPath: browserPath || '' };
      }
    } catch {
      // A partially written file will be retried on the next polling tick.
    }
  }
  return null;
}

function getJson(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path,
      agent: false,
      headers: { Host: `127.0.0.1:${port}` },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          req.destroy(new Error('DevTools response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`DevTools HTTP ${res.statusCode || 0}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Invalid DevTools JSON response'));
        }
      });
    });
    req.setTimeout(1800, () => req.destroy(new Error('DevTools request timed out')));
    req.on('error', reject);
  });
}

function isLoopbackWebSocket(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  } catch {
    return false;
  }
}

function choosePageTarget(targets) {
  const pages = (Array.isArray(targets) ? targets : [])
    .filter((target) => target?.type === 'page' && isLoopbackWebSocket(target.webSocketDebuggerUrl))
    .filter((target) => !/^(devtools:|chrome:|chrome-extension:|edge:|about:blank)/i.test(String(target.url || '')));
  if (pages.length === 0) return null;

  const score = (target) => {
    let value = 0;
    if (/antigravity/i.test(String(target.title || ''))) value += 100;
    if (/antigravity/i.test(String(target.url || ''))) value += 50;
    if (/^file:/i.test(String(target.url || ''))) value += 20;
    if (String(target.title || '').trim()) value += 1;
    return value;
  };
  pages.sort((a, b) => score(b) - score(a));
  return pages[0];
}

class CdpConnection {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    if (typeof WebSocket !== 'function') {
      throw new Error('Node.js WebSocket API is unavailable');
    }
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.addEventListener('message', (event) => this.onMessage(event.data));
    socket.addEventListener('close', () => this.failPending(new Error('CDP connection closed')));
    socket.addEventListener('error', () => this.failPending(new Error('CDP WebSocket error')));

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('CDP connection timed out')), 2500);
        socket.addEventListener('open', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
        socket.addEventListener('error', () => {
          clearTimeout(timer);
          reject(new Error('CDP WebSocket connection failed'));
        }, { once: true });
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  onMessage(data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!message || !this.pending.has(message.id)) return;
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error.message || 'CDP command failed'));
    else pending.resolve(message.result || {});
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  command(method, params = {}) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP connection is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, 2500);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    this.failPending(new Error('CDP connection closed'));
    try { this.socket?.close(); } catch {}
    this.socket = null;
  }
}

function renderProxyCapsule(data) {
  const id = 'proxy-guard-cdp-overlay';
  let host = document.getElementById(id);
  let needsPositionInit = !host || host.dataset.pgPositionReady !== '1';
  if (!host) {
    host = document.createElement('div');
    host.id = id;
    (document.documentElement || document.body)?.appendChild(host);
  }
  if (needsPositionInit) {
    host.style.cssText = 'all:initial;position:fixed;top:8px;right:150px;left:auto;bottom:auto;z-index:2147483647;pointer-events:none;width:max-content;max-width:calc(100vw - 16px);';
  } else {
    host.style.position = 'fixed';
    host.style.right = 'auto';
    host.style.bottom = 'auto';
    host.style.zIndex = '2147483647';
    host.style.pointerEvents = 'none';
    host.style.width = 'max-content';
    host.style.maxWidth = 'calc(100vw - 16px)';
  }
  if (!host.isConnected) (document.documentElement || document.body)?.appendChild(host);

  const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
  const previousStyle = shadow.getElementById('pg-style');
  if (previousStyle && previousStyle.dataset.pgVersion !== '3') {
    if (host.dataset.pgPositionMode === 'auto') needsPositionInit = true;
    if (host.__proxyGuardResizeHandler) {
      window.removeEventListener('resize', host.__proxyGuardResizeHandler);
    }
    if (host.__proxyGuardScrollHandler) window.removeEventListener('scroll', host.__proxyGuardScrollHandler, true);
    host.__proxyGuardAnchorResizeObserver?.disconnect();
    host.__proxyGuardDomObserver?.disconnect();
    delete host.__proxyGuardResizeHandler;
    delete host.__proxyGuardScrollHandler;
    delete host.__proxyGuardAnchorResizeObserver;
    delete host.__proxyGuardDomObserver;
    delete host.__proxyGuardAnchor;
    delete host.dataset.pgPositionMode;
  }
  if (!previousStyle || previousStyle.dataset.pgVersion !== '3') {
    previousStyle?.remove();
    shadow.querySelector('.card')?.remove();
    const style = document.createElement('style');
    style.id = 'pg-style';
    style.dataset.pgVersion = '3';
    style.textContent = `
      :host { all: initial; color-scheme: light dark; font-family: Inter, "Segoe UI", system-ui, sans-serif; }
      .card { position: relative; color: #f5f6fa; pointer-events: auto; }
      button { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 7px;
        padding: 7px 11px; border: 1px solid rgba(255,255,255,.18); border-radius: 999px;
        background: rgba(25,27,33,.92); color: inherit; font: 600 12px/1.2 Inter, "Segoe UI", system-ui, sans-serif; cursor: pointer;
        max-width: calc(100vw - 16px); touch-action: none; user-select: none;
        box-shadow: 0 4px 16px rgba(0,0,0,.24); backdrop-filter: blur(12px); }
      button:hover { background: rgba(38,41,50,.97); }
      button:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
      button[data-dragging="true"] { cursor: grabbing; }
      #pg-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dot { width: 8px; height: 8px; flex: 0 0 8px; border-radius: 50%; background: #9298a5; }
      .dot.ok { background: #34d399; box-shadow: 0 0 8px rgba(52,211,153,.55); }
      .dot.warn { background: #fbbf24; }
      .dot.err { background: #fb7185; }
      .panel { position: absolute; width: min(270px, calc(100vw - 16px)); max-height: min(300px, calc(100vh - 32px));
        box-sizing: border-box; overflow: auto; padding: 11px 13px;
        border: 1px solid rgba(255,255,255,.16); border-radius: 11px; background: rgba(25,27,33,.97);
        color: #eef0f5; box-shadow: 0 9px 30px rgba(0,0,0,.34); backdrop-filter: blur(14px);
        font: 12px/1.45 Inter, "Segoe UI", system-ui, sans-serif; }
      .panel[hidden] { display: none; }
      .heading { margin-bottom: 5px; color: #fff; font-weight: 700; }
      .detail { color: #c4c8d1; white-space: normal; overflow-wrap: anywhere; }
      .time { margin-top: 5px; color: #9298a5; font-size: 11px; }
      .open-link { display: inline-flex; align-items: center; justify-content: center; width: 100%;
        box-sizing: border-box; margin-top: 9px; padding: 6px 10px; border-radius: 7px;
        background: #3b82f6; color: #fff; font-weight: 600; text-decoration: none; cursor: pointer; }
      .open-link:hover { background: #2563eb; }
      .open-link:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
      .open-link[hidden] { display: none; }
    `;
    shadow.appendChild(style);

    const card = document.createElement('div');
    card.className = 'card';
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-expanded', 'false');
    const dot = document.createElement('span');
    dot.className = 'dot';
    const label = document.createElement('span');
    label.id = 'pg-label';
    button.append(dot, label);
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.hidden = true;
    const heading = document.createElement('div');
    heading.className = 'heading';
    heading.id = 'pg-heading';
    const detail = document.createElement('div');
    detail.className = 'detail';
    detail.id = 'pg-detail';
    const time = document.createElement('div');
    time.className = 'time';
    time.id = 'pg-time';
    const openLink = document.createElement('a');
    openLink.className = 'open-link';
    openLink.id = 'pg-open-local';
    openLink.target = '_blank';
    openLink.rel = 'noopener noreferrer';
    openLink.textContent = '打开本地控制台';
    openLink.hidden = true;
    openLink.addEventListener('click', (event) => {
      event.stopPropagation();
    });
    panel.append(heading, detail, time, openLink);
    card.append(button, panel);
    shadow.appendChild(card);
  }

  const button = shadow.querySelector('button');
  const panel = shadow.querySelector('.panel');
  const dot = shadow.querySelector('.dot');
  const status = String(data?.status || 'checking');
  const port = Number(data?.port || 0);
  const label = status === 'direct'
    ? '代理守护 · 直连'
    : status === 'ok'
      ? `代理正常 · ${port}`
      : status === 'error'
        ? `代理异常 · ${port}`
        : `代理检测中 · ${port || '待定'}`;

  dot.className = `dot ${status === 'ok' ? 'ok' : status === 'error' ? 'err' : status === 'checking' ? 'warn' : ''}`;
  shadow.getElementById('pg-label').textContent = label;
  shadow.getElementById('pg-heading').textContent = label;
  shadow.getElementById('pg-detail').textContent = String(data?.detail || '等待下一次检测');
  shadow.getElementById('pg-time').textContent = data?.checkedAt
    ? `最近检测：${new Date(data.checkedAt).toLocaleTimeString()}`
    : '尚无检测记录';
  button.title = String(data?.detail || label);

  const linkEl = shadow.getElementById('pg-open-local');
  const localUiUrl = /^http:\/\/127\.0\.0\.1:\d{2,5}\/?$/.test(String(data?.localUiUrl || ''))
    ? String(data.localUiUrl)
    : '';
  if (linkEl) {
    if (localUiUrl) {
      linkEl.href = localUiUrl;
      linkEl.hidden = false;
    } else {
      linkEl.removeAttribute('href');
      linkEl.hidden = true;
    }
  }

  const positionKey = 'proxy-guard-overlay-position-v1';
  const gap = 8;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const readSavedPosition = () => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(positionKey) || 'null');
      return Number.isFinite(saved?.x) && Number.isFinite(saved?.y) ? saved : null;
    } catch {
      return null;
    }
  };
  const savePosition = (x, y) => {
    try { window.localStorage.setItem(positionKey, JSON.stringify({ x, y })); } catch {}
  };
  const savedPosition = readSavedPosition();
  const getReservedZones = () => {
    const width = window.innerWidth;
    const height = window.innerHeight;
    return [
      { left: Math.max(0, width - 140), top: 0, right: width - gap, bottom: 48 },
      {
        left: Math.max(0, width - Math.min(220, width * 0.34)),
        top: Math.max(0, height - Math.min(150, height * 0.34)),
        right: width - gap,
        bottom: height - gap,
      },
    ];
  };
  const overlaps = (x, y, width, height, zone) =>
    x < zone.right && x + width > zone.left && y < zone.bottom && y + height > zone.top;
  const applyPosition = (requestedX, requestedY, { avoidReservedZones = true, persist = false } = {}) => {
    const rect = host.getBoundingClientRect();
    const viewportWidth = Math.max(1, window.innerWidth);
    const viewportHeight = Math.max(1, window.innerHeight);
    const width = rect.width;
    const height = rect.height;
    const maxX = Math.max(gap, viewportWidth - width - gap);
    const maxY = Math.max(gap, viewportHeight - height - gap);
    const desired = {
      x: clamp(Number(requestedX) || 0, gap, maxX),
      y: clamp(Number(requestedY) || 0, gap, maxY),
    };
    let next = { ...desired };
    const zones = getReservedZones();
    const isSafe = (candidate) =>
      candidate.x >= gap && candidate.y >= gap && candidate.x <= maxX && candidate.y <= maxY &&
      zones.every((zone) => !overlaps(candidate.x, candidate.y, width, height, zone));

    if (avoidReservedZones && !isSafe(next)) {
      const candidates = [];
      for (const zone of zones) {
        candidates.push(
          { x: desired.x, y: zone.top - height - gap },
          { x: desired.x, y: zone.bottom + gap },
          { x: zone.left - width - gap, y: desired.y },
          { x: zone.right + gap, y: desired.y },
        );
      }
      candidates.push({ x: viewportWidth - width - 150, y: gap });
      const safeCandidates = candidates.filter(isSafe);
      if (safeCandidates.length > 0) {
        safeCandidates.sort((a, b) =>
          Math.hypot(a.x - desired.x, a.y - desired.y) - Math.hypot(b.x - desired.x, b.y - desired.y),
        );
        next = safeCandidates[0];
      }
    }

    host.style.left = `${next.x}px`;
    host.style.top = `${next.y}px`;
    host.style.right = 'auto';
    host.style.bottom = 'auto';
    host.dataset.pgPositionReady = '1';
    host.dataset.pgX = String(next.x);
    host.dataset.pgY = String(next.y);

    const currentRect = host.getBoundingClientRect();
    const lowerHalf = currentRect.top + currentRect.height / 2 >= window.innerHeight / 2;
    const rightHalf = currentRect.left + currentRect.width / 2 >= window.innerWidth / 2;
    const availablePanelHeight = lowerHalf
      ? currentRect.top - gap * 2
      : window.innerHeight - currentRect.bottom - gap * 2;
    panel.style.maxHeight = `${Math.max(40, Math.min(300, availablePanelHeight))}px`;
    panel.style.top = lowerHalf ? 'auto' : 'calc(100% + 8px)';
    panel.style.bottom = lowerHalf ? 'calc(100% + 8px)' : 'auto';
    panel.style.right = rightHalf ? '0' : 'auto';
    panel.style.left = rightHalf ? 'auto' : '0';

    if (persist || Math.abs(next.x - desired.x) > 0.5 || Math.abs(next.y - desired.y) > 0.5) {
      savePosition(next.x, next.y);
    }
    return next;
  };

  if (button.dataset.pgDragBound !== '1') {
    let drag = null;
    let suppressClick = false;
    button.style.cursor = 'grab';
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (suppressClick) {
        event.preventDefault();
        suppressClick = false;
        return;
      }
      panel.hidden = !panel.hidden;
      button.setAttribute('aria-expanded', String(!panel.hidden));
    });
    button.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      event.stopPropagation();
      const rect = host.getBoundingClientRect();
      drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left: rect.left, top: rect.top, moved: false };
      button.dataset.dragging = 'false';
      try { button.setPointerCapture(event.pointerId); } catch {}
    });
    button.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      event.stopPropagation();
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 4) {
        drag.moved = true;
        button.dataset.dragging = 'true';
        panel.hidden = true;
        button.setAttribute('aria-expanded', 'false');
      }
      if (drag.moved) {
        applyPosition(drag.left + dx, drag.top + dy, { avoidReservedZones: false });
      }
    });
    const finishDrag = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      event.stopPropagation();
      const moved = drag.moved;
      drag = null;
      button.dataset.dragging = 'false';
      if (moved) {
        const rect = host.getBoundingClientRect();
        applyPosition(rect.left, rect.top, { avoidReservedZones: true, persist: true });
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 500);
      }
      try { if (button.hasPointerCapture(event.pointerId)) button.releasePointerCapture(event.pointerId); } catch {}
    };
    button.addEventListener('pointerup', finishDrag);
    button.addEventListener('pointercancel', finishDrag);
    button.dataset.pgDragBound = '1';
  }

  if (typeof host.__proxyGuardResizeHandler !== 'function') {
    host.__proxyGuardResizeHandler = () => {
      if (!host.isConnected) return;
      const rect = host.getBoundingClientRect();
      applyPosition(rect.left, rect.top, { avoidReservedZones: true });
    };
    window.addEventListener('resize', host.__proxyGuardResizeHandler, { passive: true });
  }

  const currentRect = host.getBoundingClientRect();
  if (needsPositionInit) {
    const defaultX = Math.max(gap, window.innerWidth - currentRect.width - 150);
    applyPosition(savedPosition?.x ?? defaultX, savedPosition?.y ?? gap, { avoidReservedZones: true });
  } else {
    applyPosition(currentRect.left, currentRect.top, { avoidReservedZones: true });
  }
  return true;
}

function removeProxyCapsule() {
  const host = document.getElementById('proxy-guard-cdp-overlay');
  if (host?.__proxyGuardResizeHandler) {
    window.removeEventListener('resize', host.__proxyGuardResizeHandler);
  }
  if (host?.__proxyGuardScrollHandler) window.removeEventListener('scroll', host.__proxyGuardScrollHandler, true);
  host?.__proxyGuardAnchorResizeObserver?.disconnect();
  host?.__proxyGuardDomObserver?.disconnect();
  host?.remove();
  return true;
}

export class AntigravityCdpOverlay {
  constructor({ isEnabled, getPayload, onStatus }) {
    this.isEnabled = isEnabled;
    this.getPayload = getPayload;
    this.onStatus = onStatus;
    this.connection = null;
    this.targetKey = '';
    this.port = 0;
    this.lastPayloadJson = null;
    this.busy = false;
    this.stopping = false;
    this.timer = null;
    this.status = { enabled: true, connected: false, port: 0, message: '等待 CDP 探测' };
  }

  start() {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref?.();
    this.tick();
  }

  getStatus() {
    return { ...this.status };
  }

  report(status) {
    this.status = status;
    try { this.onStatus?.(this.getStatus()); } catch {}
  }

  async evaluate(expression) {
    if (!this.connection) throw new Error('CDP connection is not open');
    const response = await this.connection.command('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false,
    });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.text || 'Renderer evaluation failed');
    }
    return response.result?.value;
  }

  async detach(remove = false) {
    const connection = this.connection;
    this.connection = null;
    this.targetKey = '';
    this.port = 0;
    this.lastPayloadJson = null;
    if (connection && remove) {
      try {
        const source = `(${removeProxyCapsule.toString()})()`;
        await connection.command('Runtime.evaluate', { expression: source, returnByValue: true });
      } catch {}
    }
    connection?.close();
  }

  async tick() {
    if (this.busy || this.stopping) return;
    this.busy = true;
    let activePort = 0;
    try {
      if (!this.isEnabled()) {
        await this.detach(true);
        this.report({ enabled: false, connected: false, port: 0, message: '主窗口浮层已关闭' });
        return;
      }

      const active = readDevToolsActivePort();
      if (!active) {
        await this.detach(false);
        this.report({
          enabled: true,
          connected: false,
          port: 0,
          message: '未找到 DevToolsActivePort；需用 --remote-debugging-port=0 启动 Antigravity',
        });
        return;
      }
      activePort = active.port;

      let targets;
      try {
        targets = await getJson(active.port, '/json/list');
      } catch {
        await this.detach(false);
        this.report({ enabled: true, connected: false, port: active.port, message: '调试端口无法连接，或端口文件已过期' });
        return;
      }
      if (this.stopping) return;

      const target = choosePageTarget(targets);
      if (!target) {
        await this.detach(false);
        this.report({ enabled: true, connected: false, port: active.port, message: 'CDP 可用，但没有找到可注入的主窗口页面' });
        return;
      }

      const targetKey = `${active.port}:${target.id || target.webSocketDebuggerUrl}`;
      if (this.targetKey !== targetKey || !this.connection || this.connection.socket?.readyState !== WebSocket.OPEN) {
        await this.detach(false);
        const connection = new CdpConnection(target.webSocketDebuggerUrl);
        await connection.connect();
        if (this.stopping) {
          connection.close();
          return;
        }
        this.connection = connection;
        this.targetKey = targetKey;
        this.port = active.port;
      }

      const payloadJson = JSON.stringify(this.getPayload());
      if (payloadJson !== this.lastPayloadJson) {
        const expression = `(${renderProxyCapsule.toString()})(${payloadJson})`;
        await this.evaluate(expression);
        this.lastPayloadJson = payloadJson;
      }
      this.report({ enabled: true, connected: true, port: active.port, message: '已连接并注入 Antigravity 主窗口' });
    } catch {
      await this.detach(false);
      this.report({ enabled: true, connected: false, port: activePort, message: '页面正在重载或 CDP 暂不可用，将自动重试' });
    } finally {
      this.busy = false;
    }
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.detach(true);
  }
}