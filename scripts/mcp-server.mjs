/**
 * proxy-guard MCP App server (zero external dependencies, Node v24+).
 */

import { execFile, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { AntigravityCdpOverlay } from './cdp-overlay.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(process.env.PROXY_GUARD_ROOT || dirname(SCRIPT_DIR));
const RUNTIME_DIR = join(PLUGIN_ROOT, '.runtime');
const SETTINGS_PATH = join(RUNTIME_DIR, 'settings.json');
const TASK_STATE_PATH = join(RUNTIME_DIR, 'task-state.json');
const UI_HTML_PATH = join(PLUGIN_ROOT, 'ui', 'app.html');
const ASSETS_LOGO_PATH = join(PLUGIN_ROOT, 'assets', 'logo.svg');
const LOCAL_UI_URL_PATH = join(RUNTIME_DIR, 'local-ui.url');
const LOCAL_UI_DEFAULT_PORT = Number(process.env.PROXY_GUARD_LOCAL_UI_PORT) || 24580;
const ENV_HELPER_PS1 = join(SCRIPT_DIR, 'env-helper.ps1');
const NOTIFY_PS1 = join(SCRIPT_DIR, 'notify.ps1');
const RESTART_VBS = join(SCRIPT_DIR, 'restart-detached.vbs');
const PS_EXE = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const WSCRIPT_EXE = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'wscript.exe',
);
const CURL_EXE = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'curl.exe',
);
const IPCONFIG_EXE = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'ipconfig.exe',
);
const REG_EXE = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'reg.exe',
);

const APP_URI = 'ui://proxy-guard/app.html';
const SUPPORTED_MCP_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_MCP_VERSION = '2025-03-26';

mkdirSync(RUNTIME_DIR, { recursive: true });

// ---------- Settings & Task State ----------

const DEFAULT_SETTINGS = {
  monitorMode: 'task_only',
  intervalSec: 30,
  autoRestartOnEnvChange: true,
  notifyOnRecovery: true,
  soundEnabled: true,
  overlayEnabled: true,
  autoHandleNetworkChange: true,
  explicitlyDisabled: false,
};

function loadSettings() {
  try {
    if (existsSync(SETTINGS_PATH)) {
      const raw = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
      return {
        monitorMode: ['task_only', 'always', 'off'].includes(raw?.monitorMode)
          ? raw.monitorMode
          : DEFAULT_SETTINGS.monitorMode,
        intervalSec: Math.max(
          15,
          Math.min(300, Number(raw?.intervalSec) || DEFAULT_SETTINGS.intervalSec),
        ),
        autoRestartOnEnvChange:
          typeof raw?.autoRestartOnEnvChange === 'boolean'
            ? raw.autoRestartOnEnvChange
            : DEFAULT_SETTINGS.autoRestartOnEnvChange,
        notifyOnRecovery:
          typeof raw?.notifyOnRecovery === 'boolean'
            ? raw.notifyOnRecovery
            : DEFAULT_SETTINGS.notifyOnRecovery,
        soundEnabled:
          typeof raw?.soundEnabled === 'boolean'
            ? raw.soundEnabled
            : DEFAULT_SETTINGS.soundEnabled,
        overlayEnabled:
          typeof raw?.overlayEnabled === 'boolean'
            ? raw.overlayEnabled
            : DEFAULT_SETTINGS.overlayEnabled,
        autoHandleNetworkChange:
          typeof raw?.autoHandleNetworkChange === 'boolean'
            ? raw.autoHandleNetworkChange
            : DEFAULT_SETTINGS.autoHandleNetworkChange,
        explicitlyDisabled: Boolean(raw?.explicitlyDisabled),
      };
    }
  } catch {
    // fallback to defaults
  }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(settings) {
  try {
    mkdirSync(RUNTIME_DIR, { recursive: true });
    const tmp = `${SETTINGS_PATH}.tmp`;
    writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8');
    renameSync(tmp, SETTINGS_PATH);
  } catch {
    try {
      writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }
}

function readTaskState() {
  const nowSec = Date.now() / 1000;
  try {
    if (!existsSync(TASK_STATE_PATH)) {
      return { activeTaskCount: 0, activeConversations: {}, lastStop: null, lastErrorAt: 0 };
    }
    const raw = JSON.parse(readFileSync(TASK_STATE_PATH, 'utf8'));
    const convs = raw?.activeConversations && typeof raw.activeConversations === 'object'
      ? raw.activeConversations
      : {};
    let count = 0;
    for (const key of Object.keys(convs)) {
      const entry = convs[key];
      if (entry && nowSec - Number(entry.lastEventAt || 0) <= 600) {
        count += 1;
      }
    }
    return {
      activeTaskCount: count,
      activeConversations: convs,
      lastStop: raw?.lastStop || null,
      lastErrorAt: Number(raw?.lastErrorAt || 0),
    };
  } catch {
    return { activeTaskCount: 0, activeConversations: {}, lastStop: null, lastErrorAt: 0 };
  }
}

function parsePortFromProxyUrl(url) {
  if (!url) return 0;
  const m = String(url).match(/:(\d{2,5})\s*$/);
  return m ? Number(m[1]) : 0;
}

// ---------- Network Snapshot & DNS Flush ----------

const VIRTUAL_IFACE_RE = /radmin|vethernet|wsl|docker|vmware|virtualbox|vbox|hyper-v|tailscale|wireguard|zerotier|hamachi|tap|tun|loopback|clash|mihomo|sing-box|meta|wintun|utun/i;

function computeIpv4Subnet(address, netmask) {
  const addrParts = String(address || '').split('.').map(Number);
  const maskParts = String(netmask || '').split('.').map(Number);
  if (addrParts.length !== 4 || maskParts.length !== 4) return '';
  if (addrParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return '';
  if (maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return '';
  const netAddr = addrParts.map((a, i) => a & maskParts[i]).join('.');
  let prefix = 0;
  for (const octet of maskParts) {
    let b = octet;
    while (b) {
      prefix += b & 1;
      b >>>= 1;
    }
  }
  return `${netAddr}/${prefix}`;
}

function captureNetworkSnapshot() {
  const all = [];
  const primary = [];
  const ifaces = networkInterfaces();
  for (const [iface, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const item of addrs) {
      if (!item || item.internal) continue;
      if (item.family !== 'IPv4' && item.family !== 4) continue;
      if (!item.address || item.address.startsWith('169.254.')) continue;
      const subnet = computeIpv4Subnet(item.address, item.netmask) || item.address;
      const entry = { iface, address: item.address, subnet };
      all.push(entry);
      if (!VIRTUAL_IFACE_RE.test(iface)) {
        primary.push(entry);
      }
    }
  }
  const entries = (primary.length > 0 ? primary : all).sort(
    (a, b) => a.iface.localeCompare(b.iface) || a.address.localeCompare(b.address),
  );
  const signature = entries.map((e) => `${e.iface}=${e.address}|${e.subnet}`).join(';');
  const summary = entries.length > 0
    ? entries.map((e) => `${e.iface} ${e.address} (${e.subnet})`).join(' · ')
    : '离线（无可用网卡）';
  return {
    online: entries.length > 0,
    signature,
    summary,
    interfaces: entries,
  };
}

function flushWindowsDns() {
  return new Promise((resolvePromise) => {
    execFile(IPCONFIG_EXE, ['/flushdns'], { windowsHide: true, timeout: 8000 }, (err) => {
      resolvePromise({
        ok: !err,
        error: err ? (err.message || 'flush failed') : '',
      });
    });
  });
}

// ---------- Runtime State ----------

const initialNet = captureNetworkSnapshot();

const state = {
  activePort: parsePortFromProxyUrl(
    process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy,
  ),
  configuredPort: 0,
  configuredHttpProxy: '',
  settings: loadSettings(),
  taskState: readTaskState(),
  network: {
    ...initialNet,
    lastChangeAt: '',
    lastChangeText: '',
  },
  lastOnlineSignature: initialNet.online ? initialNet.signature : '',
  lastOnlineSummary: initialNet.online ? initialNet.summary : '',
  recentNetworkChangeAt: 0,
  overlayStatus: {
    enabled: true,
    connected: false,
    port: 0,
    message: '等待 CDP 探测',
  },
  checking: false,
  lastCheck: null,
  lastDeep: null,
  failStreak: 0,
  prevPassed: null,
  lastAlertAt: 0,
  lastAlertReason: '',
  failedSinceAt: 0,
  lastHandledErrorAt: 0,
  restartScheduled: false,
  localUiUrl: '',
  logs: [],
};

function addLog(msg) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  state.logs.push(`[${hh}:${mm}:${ss}] ${msg}`);
  if (state.logs.length > 50) {
    state.logs = state.logs.slice(-50);
  }
}

addLog(`proxy-guard 服务启动（当前进程代理端口：${state.activePort || '直连'}）`);
addLog(`当前本地网络：${initialNet.summary}`);

// ---------- PowerShell / OS Helpers ----------

function runEnvHelper(action, port = 0) {
  return new Promise((resolvePromise) => {
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      ENV_HELPER_PS1,
      '-Action',
      action,
    ];
    if (port > 0) {
      args.push('-Port', String(port));
    }
    execFile(PS_EXE, args, { windowsHide: true, timeout: 25000, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        resolvePromise({ ok: false, message: err.message, configuredPort: state.configuredPort });
        return;
      }
      const line = String(stdout || '').trim().split(/\r?\n/).pop() || '';
      try {
        resolvePromise(JSON.parse(line));
      } catch {
        resolvePromise({ ok: false, message: `解析输出失败: ${line}` });
      }
    });
  });
}

const ENV_CACHE_TTL_MS = 8000;
let envCacheAt = 0;
let envRefreshInFlight = null;

function readConfiguredEnvViaReg() {
  return new Promise((resolvePromise) => {
    execFile(
      REG_EXE,
      ['query', 'HKCU\\Environment'],
      { windowsHide: true, timeout: 4000, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const msg = `${stdout || ''}\n${stderr || ''}\n${err.message || ''}`;
          if (err.code === 1 && /unable to find|找不到|ERROR:/i.test(msg)) {
            resolvePromise({ configuredPort: 0, httpProxy: '', httpsProxy: '', noProxy: '' });
            return;
          }
          resolvePromise(null);
          return;
        }
        let httpProxy = '';
        let httpsProxy = '';
        let noProxy = '';
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const m = line.match(/^\s*(HTTP_PROXY|HTTPS_PROXY|NO_PROXY)\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i);
          if (!m) continue;
          const key = m[1].toUpperCase();
          const val = m[2].trim();
          if (key === 'HTTP_PROXY') httpProxy = val;
          else if (key === 'HTTPS_PROXY') httpsProxy = val;
          else if (key === 'NO_PROXY') noProxy = val;
        }
        const configuredPort = parsePortFromProxyUrl(httpProxy) || parsePortFromProxyUrl(httpsProxy);
        resolvePromise({ configuredPort, httpProxy, httpsProxy, noProxy });
      },
    );
  });
}

async function refreshConfiguredEnv(force = false) {
  if (!force && envCacheAt > 0 && Date.now() - envCacheAt < ENV_CACHE_TTL_MS) {
    return {
      configuredPort: state.configuredPort,
      httpProxy: state.configuredHttpProxy,
    };
  }
  if (envRefreshInFlight) {
    return envRefreshInFlight;
  }
  envRefreshInFlight = (async () => {
    try {
      let res = await readConfiguredEnvViaReg();
      if (!res) {
        res = await runEnvHelper('status');
      }
      if (typeof res?.configuredPort === 'number') {
        state.configuredPort = res.configuredPort;
        state.configuredHttpProxy = res.httpProxy || '';
        envCacheAt = Date.now();
      }
      return res;
    } finally {
      envRefreshInFlight = null;
    }
  })();
  return envRefreshInFlight;
}

refreshConfiguredEnv(true).catch(() => {});

function sendWindowsNotification(title, body, level = 'warning', actionUrl = state.localUiUrl) {
  return new Promise((resolvePromise) => {
    try {
      const args = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        NOTIFY_PS1,
        '-Title',
        title,
        '-Body',
        body,
        '-Level',
        level,
      ];
      if (!state.settings.soundEnabled) {
        args.push('-Silent');
      }
      if (actionUrl && String(actionUrl).startsWith('http://127.0.0.1:')) {
        args.push('-ActionUrl', String(actionUrl));
      }
      execFile(
        PS_EXE,
        args,
        { windowsHide: true, timeout: 15000, encoding: 'utf8' },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message || 'unknown error').trim();
            addLog(`系统通知发送失败：${msg}`);
            resolvePromise({ ok: false, error: msg });
            return;
          }
          resolvePromise({ ok: true, output: String(stdout || '').trim() });
        },
      );
    } catch (err) {
      const msg = err?.message || String(err);
      addLog(`系统通知异常：${msg}`);
      resolvePromise({ ok: false, error: msg });
    }
  });
}

function triggerDetachedRestart(delaySec = 2) {
  try {
    const child = spawn(WSCRIPT_EXE, [RESTART_VBS, String(delaySec)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    state.restartScheduled = true;
    addLog(`已触发 Antigravity 自动重启（${delaySec} 秒后执行）`);
    return true;
  } catch (err) {
    addLog(`触发自动重启失败：${err?.message || err}`);
    return false;
  }
}

// ---------- Pure Node.js Proxy Probing (net + tls) ----------

function decodeChunkedBody(rawBuf) {
  let offset = 0;
  const parts = [];
  while (offset < rawBuf.length) {
    const crlf = rawBuf.indexOf('\r\n', offset);
    if (crlf < 0) break;
    const sizeLine = rawBuf.subarray(offset, crlf).toString('ascii').split(';')[0].trim();
    const size = parseInt(sizeLine, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const dataStart = crlf + 2;
    const dataEnd = Math.min(rawBuf.length, dataStart + size);
    parts.push(rawBuf.subarray(dataStart, dataEnd));
    offset = dataEnd + 2;
  }
  return Buffer.concat(parts).toString('utf8');
}

function probeProxyViaConnect(port, host, targetPort, method, reqPath, headers = {}, body = '', timeoutMs = 7000) {
  return new Promise((resolvePromise) => {
    const startMs = Date.now();
    let settled = false;
    let rawSock = null;
    let tlsSock = null;

    function done(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tlsSock?.destroy(); } catch {}
      try { rawSock?.destroy(); } catch {}
      resolvePromise({
        proxyCode: 0,
        statusCode: 0,
        body: '',
        latencyMs: Date.now() - startMs,
        error: '',
        ...result,
      });
    }

    const timer = setTimeout(() => {
      done({ error: 'timeout' });
    }, timeoutMs);

    rawSock = net.connect({ host: '127.0.0.1', port });

    let connectBuf = Buffer.alloc(0);
    let handshakeDone = false;

    const onConnectData = (chunk) => {
      connectBuf = Buffer.concat([connectBuf, chunk]);
      const idx = connectBuf.indexOf('\r\n\r\n');
      if (idx < 0) return;

      handshakeDone = true;
      rawSock.removeListener('data', onConnectData);

      const headerStr = connectBuf.subarray(0, idx).toString('latin1');
      const m = headerStr.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
      const proxyCode = m ? Number(m[1]) : -2;
      if (proxyCode !== 200) {
        done({ proxyCode, error: `proxy HTTP ${proxyCode}` });
        return;
      }

      const chunks = [];
      tlsSock = tls.connect({
        socket: rawSock,
        servername: host,
      });

      tlsSock.on('secureConnect', () => {
        const hdrs = {
          Host: host,
          Connection: 'close',
          'Accept-Encoding': 'identity',
          ...headers,
        };
        if (body) {
          hdrs['Content-Length'] = String(Buffer.byteLength(body, 'utf8'));
        }
        let reqText = `${method} ${reqPath} HTTP/1.1\r\n`;
        for (const [k, v] of Object.entries(hdrs)) {
          reqText += `${k}: ${v}\r\n`;
        }
        reqText += `\r\n${body || ''}`;
        tlsSock.write(reqText);
      });

      tlsSock.on('data', (d) => chunks.push(d));

      const finishTls = () => {
        const full = Buffer.concat(chunks);
        const sep = full.indexOf('\r\n\r\n');
        if (sep < 0) {
          done({ proxyCode: 200, statusCode: 0, error: 'empty HTTP response' });
          return;
        }
        const respHdr = full.subarray(0, sep).toString('latin1');
        const statusMatch = respHdr.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        const rawBody = full.subarray(sep + 4);
        const isChunked = /transfer-encoding:\s*chunked/i.test(respHdr);
        const textBody = isChunked ? decodeChunkedBody(rawBody) : rawBody.toString('utf8');
        done({
          proxyCode: 200,
          statusCode,
          body: textBody,
        });
      };

      tlsSock.on('end', finishTls);
      tlsSock.on('close', () => {
        if (!settled && chunks.length > 0) finishTls();
        else if (!settled) done({ proxyCode: 200, statusCode: 0, error: 'tls closed' });
      });
      tlsSock.on('error', (e) => {
        done({ proxyCode: 200, statusCode: 0, error: e?.message || 'tls error' });
      });
    };

    rawSock.on('connect', () => {
      rawSock.write(
        `CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\nProxy-Connection: close\r\n\r\n`,
      );
    });

    rawSock.on('data', onConnectData);
    rawSock.on('error', (e) => {
      done({
        proxyCode: handshakeDone ? 200 : -1,
        error: e?.message || 'tcp error',
      });
    });
    rawSock.on('end', () => {
      if (!handshakeDone) done({ proxyCode: -2, error: 'proxy closed during CONNECT' });
    });
  });
}

function getEffectiveProbePort() {
  return state.activePort > 0 ? state.activePort : state.configuredPort;
}

async function runQuickProbe(port) {
  if (!port || port <= 0) {
    return {
      port: 0,
      proxyCode: 0,
      statusCode: 0,
      latencyMs: 0,
      passed: true,
      failReason: '',
      retried: false,
      mode: 'quick',
      checkedAt: new Date().toISOString(),
    };
  }

  let retried = false;
  let res = await probeProxyViaConnect(
    port,
    'connectivitycheck.gstatic.com',
    443,
    'GET',
    '/generate_204',
    { 'User-Agent': 'Mozilla/5.0' },
    '',
    7000,
  );

  if (res.proxyCode === 200 && res.statusCode === 0) {
    await new Promise((r) => setTimeout(r, 800));
    retried = true;
    res = await probeProxyViaConnect(
      port,
      'connectivitycheck.gstatic.com',
      443,
      'GET',
      '/generate_204',
      { 'User-Agent': 'Mozilla/5.0' },
      '',
      5000,
    );
  }

  let passed = false;
  let failReason = '';
  if (res.proxyCode !== 200) {
    if (res.proxyCode === -1 || res.proxyCode === 0) {
      failReason = `本地代理端口 127.0.0.1:${port} 无法连接（代理软件可能未运行）`;
    } else if (res.proxyCode === -2) {
      failReason = `本地端口 127.0.0.1:${port} 不是有效的 HTTP 代理`;
    } else {
      failReason = `本地代理端口 127.0.0.1:${port} 上游异常 (HTTP ${res.proxyCode})`;
    }
  } else if (res.statusCode === 204 || res.statusCode === 200) {
    passed = true;
  } else if (res.statusCode > 0) {
    failReason = `Google 连通性检测异常 (HTTP ${res.statusCode})`;
  } else {
    failReason = '代理节点无响应或超时，请切换节点';
  }

  return {
    port,
    proxyCode: res.proxyCode,
    statusCode: res.statusCode,
    latencyMs: res.latencyMs,
    passed,
    failReason,
    retried,
    mode: 'quick',
    checkedAt: new Date().toISOString(),
  };
}

const GOOGLE_BLOCKED_REGIONS = new Set(['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'CU', 'SY']);

function probeGoogleGeoRegion(port, timeoutMs = 9000) {
  return new Promise((resolvePromise) => {
    const startMs = Date.now();
    let settled = false;
    let rawSock = null;
    let tlsSock = null;

    function done(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tlsSock?.destroy(); } catch {}
      try { rawSock?.destroy(); } catch {}
      resolvePromise({
        region: '',
        latencyMs: Date.now() - startMs,
        error: '',
        ...result,
      });
    }

    const timer = setTimeout(() => {
      done({ error: 'timeout' });
    }, timeoutMs);

    rawSock = net.connect({ host: '127.0.0.1', port });
    let connectBuf = Buffer.alloc(0);
    let handshakeDone = false;

    const onConnectData = (chunk) => {
      connectBuf = Buffer.concat([connectBuf, chunk]);
      const idx = connectBuf.indexOf('\r\n\r\n');
      if (idx < 0) return;

      handshakeDone = true;
      rawSock.removeListener('data', onConnectData);

      const headerStr = connectBuf.subarray(0, idx).toString('latin1');
      const m = headerStr.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
      const proxyCode = m ? Number(m[1]) : -2;
      if (proxyCode !== 200) {
        done({ error: `proxy HTTP ${proxyCode}` });
        return;
      }

      let text = '';
      tlsSock = tls.connect({
        socket: rawSock,
        servername: 'www.youtube.com',
        ALPNProtocols: ['http/1.1'],
      });

      tlsSock.on('secureConnect', () => {
        tlsSock.write(
          'GET /premium HTTP/1.1\r\n' +
          'Host: www.youtube.com\r\n' +
          'Connection: close\r\n' +
          'Accept-Encoding: identity\r\n' +
          'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36\r\n' +
          'Accept-Language: en-US,en;q=0.9\r\n\r\n',
        );
      });

      tlsSock.on('data', (d) => {
        text += d.toString('utf8');
        const hit = text.match(/"INNERTUBE_CONTEXT_GL"\s*:\s*"([A-Z]{2})"/);
        if (hit) {
          done({ region: hit[1].toUpperCase() });
          return;
        }
        if (text.length > 320000) {
          done({ error: 'limit reached' });
        }
      });

      const onEnd = () => {
        const hit = text.match(/"INNERTUBE_CONTEXT_GL"\s*:\s*"([A-Z]{2})"/);
        done({ region: hit ? hit[1].toUpperCase() : '' });
      };
      tlsSock.on('end', onEnd);
      tlsSock.on('close', onEnd);
      tlsSock.on('error', (e) => done({ error: e?.message || 'tls error' }));
    };

    rawSock.on('connect', () => {
      rawSock.write(
        'CONNECT www.youtube.com:443 HTTP/1.1\r\nHost: www.youtube.com:443\r\nProxy-Connection: close\r\n\r\n',
      );
    });
    rawSock.on('data', onConnectData);
    rawSock.on('error', (e) => done({ error: e?.message || 'tcp error' }));
    rawSock.on('end', () => {
      if (!handshakeDone) done({ error: 'proxy closed during CONNECT' });
    });
  });
}

const GEMINI_BLOCKED_ISO3 = new Set(['CHN', 'HKG', 'MAC', 'RUS', 'BLR', 'IRN', 'PRK', 'CUB', 'SYR']);

function probeGeminiWebRegion(port, timeoutSec = 12) {
  return new Promise((resolvePromise) => {
    const startMs = Date.now();
    execFile(
      CURL_EXE,
      [
        '-sS',
        '-L',
        '--compressed',
        '-x',
        `http://127.0.0.1:${port}`,
        '--max-time',
        String(timeoutSec),
        '-A',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        '-H',
        'Accept-Language: en-US,en;q=0.9',
        'https://gemini.google.com',
      ],
      {
        windowsHide: true,
        timeout: (timeoutSec + 2) * 1000,
        maxBuffer: 8 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout) => {
        const body = String(stdout || '');
        const latencyMs = Date.now() - startMs;
        if (err && body.length === 0) {
          resolvePromise({ available: null, region: '', latencyMs, bytes: 0, error: err.message });
          return;
        }
        const isoMatch = body.match(/,2,1,200,\\?"([A-Z]{3})\\?"/);
        const region = isoMatch ? isoMatch[1].toUpperCase() : '';
        const flagTrue = /\\?"45631641\\?"\s*:\s*true|45631641,null,true/.test(body);
        const flagFalse = /\\?"45631641\\?"\s*:\s*false|45631641,null,false/.test(body);
        const unavailText = /isn't currently supported in your country|not available in your country|region_not_supported/i.test(body);

        let available = null;
        if (flagTrue && !unavailText) {
          available = true;
        } else if (
          flagFalse ||
          unavailText ||
          (region && GEMINI_BLOCKED_ISO3.has(region)) ||
          (body.length > 50000 && !flagTrue && body.includes('BardChatUi'))
        ) {
          available = false;
        }

        resolvePromise({
          available,
          region,
          latencyMs,
          bytes: body.length,
          error: err ? err.message : '',
        });
      },
    );
  });
}

async function runDeepProbe(port) {
  const quick = await runQuickProbe(port);
  if (!port || port <= 0) {
    return {
      ...quick,
      mode: 'deep',
      ip: '',
      country: '',
      googleCode: 0,
      googleLoc: '',
      googleRegion: '',
      geminiAvailable: null,
      geminiRegion: '',
    };
  }
  if (quick.proxyCode !== 200) {
    return {
      ...quick,
      mode: 'deep',
      ip: '',
      country: '',
      googleCode: 0,
      googleLoc: '',
      googleRegion: '',
      geminiAvailable: null,
      geminiRegion: '',
    };
  }

  const [cfRes, gRes, ytGeo, geminiWeb] = await Promise.all([
    probeProxyViaConnect(
      port,
      'www.cloudflare.com',
      443,
      'GET',
      '/cdn-cgi/trace',
      { 'User-Agent': 'Mozilla/5.0' },
      '',
      6000,
    ),
    probeProxyViaConnect(
      port,
      'daily-cloudcode-pa.googleapis.com',
      443,
      'POST',
      '/v1internal:fetchAvailableModels',
      {
        'Content-Type': 'application/json',
        'User-Agent': 'AntigravityProxyGuard/1.0',
      },
      '{}',
      8000,
    ),
    probeGoogleGeoRegion(port, 9000),
    probeGeminiWebRegion(port, 12),
  ]);

  let ip = '';
  let country = '';
  if (cfRes.body) {
    for (const line of cfRes.body.split(/\r?\n/)) {
      const mIp = line.match(/^ip=(.+)$/);
      const mLoc = line.match(/^loc=(.+)$/);
      if (mIp) ip = mIp[1].trim();
      if (mLoc) country = mLoc[1].trim().toUpperCase();
    }
  }

  let googleLoc = '';
  if (gRes.body) {
    const locM = gRes.body.match(/"detected_location"\s*:\s*"([A-Za-z]{2})"/);
    if (locM) googleLoc = locM[1].toUpperCase();
    else if (gRes.body.includes('LOCATION_NOT_ELIGIBLE')) googleLoc = '未知';
  }

  const googleRegion = ytGeo?.region || '';
  const geminiAvailable = geminiWeb?.available ?? null;
  const geminiRegion = geminiWeb?.region || '';

  let passed = quick.passed;
  let failReason = quick.failReason;
  if (googleLoc) {
    passed = false;
    failReason = `Google 判定地区不合规 (${googleLoc})，请切换节点或分流`;
  } else if (geminiRegion && GEMINI_BLOCKED_ISO3.has(geminiRegion)) {
    passed = false;
    failReason = `Gemini 判定地区为 ${geminiRegion}（CF 显示 ${country || '?'}，疑似送中/不支持），请切换节点`;
  } else if (geminiAvailable === false) {
    passed = false;
    failReason = `Gemini 网页判定当前 IP 不可用（区域受限${geminiRegion ? ` · ${geminiRegion}` : ''}），请切换节点`;
  } else if (googleRegion && GOOGLE_BLOCKED_REGIONS.has(googleRegion)) {
    passed = false;
    failReason = (country && country !== googleRegion)
      ? `Google 判定地区为 ${googleRegion}（CF 显示 ${country}，疑似送中），API 不支持，请换节点`
      : `Google 判定地区为 ${googleRegion}（不支持区域），请切换节点`;
  } else if (gRes.statusCode !== 200 && gRes.statusCode !== 401) {
    passed = false;
    failReason = gRes.statusCode > 0
      ? `Google 接口返回异常 (HTTP ${gRes.statusCode})`
      : 'Google Antigravity 接口无响应或超时，请切换节点';
  } else if (country === 'CN' || country === 'HK' || country === 'MO') {
    passed = false;
    failReason = `出口 IP 归属 ${country}，Google AI 不支持，请切换节点`;
  }

  const deepObj = {
    port,
    proxyCode: quick.proxyCode,
    statusCode: quick.statusCode,
    latencyMs: gRes.latencyMs || quick.latencyMs,
    passed,
    failReason,
    retried: quick.retried,
    mode: 'deep',
    ip,
    country,
    googleCode: gRes.statusCode,
    googleLoc,
    googleRegion,
    geminiAvailable,
    geminiRegion,
    checkedAt: new Date().toISOString(),
  };
  state.lastDeep = deepObj;
  return deepObj;
}

// ---------- Check Orchestrator & Notification Rules ----------

let checkPromise = null;
let checkIsDeep = false;

async function performCheck({ deep = false, manual = false, source = 'auto' } = {}) {
  if (checkPromise) {
    if (deep && !checkIsDeep) {
      await checkPromise;
    } else {
      return checkPromise;
    }
  }
  state.checking = true;
  checkIsDeep = Boolean(deep);

  checkPromise = (async () => {
    try {
      await refreshConfiguredEnv();
      const port = getEffectiveProbePort();
      const result = deep ? await runDeepProbe(port) : await runQuickProbe(port);
      state.lastCheck = result;

      if (port <= 0) {
        if (manual) addLog('当前未启用代理（直连模式），跳过网络探活');
        return result;
      }

      const isRecentNetworkSwitch =
        source === '网络切换复检' ||
        (state.recentNetworkChangeAt > 0 && Date.now() - state.recentNetworkChangeAt <= 90_000);

      if (!result.passed) {
        state.failStreak += 1;
        if (!state.failedSinceAt) state.failedSinceAt = Date.now();
        const retryTag = result.retried ? '（已重测确认）' : '';
        addLog(`[${source}] 检测不通过${retryTag}：${result.failReason}`);

        const isRegionFail = /送中|不支持|地区|LOCATION_NOT_ELIGIBLE/.test(result.failReason || '');
        const switchHint = isRecentNetworkSwitch && !isRegionFail
          ? '\n提示：刚检测到热点/网络切换，若代理软件测速持续失败请重启代理软件刷新内核连接'
          : '';
        if (switchHint) {
          addLog('提示：刚检测到网络切换，若代理软件测速异常请重启代理客户端刷新内核连接');
        }

        const nowMs = Date.now();
        const cooldownOk = nowMs - state.lastAlertAt >= 120_000;
        const shouldNotify =
          state.prevPassed !== false ||
          result.failReason !== state.lastAlertReason ||
          cooldownOk ||
          manual;

        if (shouldNotify) {
          sendWindowsNotification(
            'Antigravity 代理检测未通过',
            `${result.failReason}\n端口 127.0.0.1:${port} · 连续失败 ${state.failStreak} 次${switchHint}`,
            'warning',
          );
          state.lastAlertAt = nowMs;
          state.lastAlertReason = result.failReason;
        }
        state.prevPassed = false;
      } else {
        const wasFailed = state.prevPassed === false;
        state.failStreak = 0;
        state.failedSinceAt = 0;
        state.lastAlertReason = '';

        let finalResult = result;
        if (wasFailed && !deep) {
          addLog('检测到节点已连通，自动校验 Google 地区资格…');
          finalResult = await runDeepProbe(port);
          state.lastCheck = finalResult;
        }

        if (!finalResult.passed) {
          state.failStreak = 1;
          state.failedSinceAt = Date.now();
          state.prevPassed = false;
          const isRegionFail = /送中|不支持|地区|LOCATION_NOT_ELIGIBLE/.test(finalResult.failReason || '');
          const switchHint = isRecentNetworkSwitch && !isRegionFail
            ? '\n提示：刚检测到热点/网络切换，若代理软件测速持续失败请重启代理软件刷新内核连接'
            : '';
          if (switchHint) {
            addLog('提示：刚检测到网络切换，若代理软件测速异常请重启代理客户端刷新内核连接');
          }
          addLog(`地区校验未通过：${finalResult.failReason}`);
          sendWindowsNotification(
            'Antigravity 代理地区校验未通过',
            `${finalResult.failReason}${switchHint}`,
            'warning',
          );
          state.lastAlertAt = Date.now();
          state.lastAlertReason = finalResult.failReason;
          return finalResult;
        }

        if (wasFailed) {
          const geoParts = [];
          if (finalResult.country) geoParts.push(`出口 ${finalResult.ip} (${finalResult.country})`);
          if (finalResult.geminiRegion) geoParts.push(`Gemini: ${finalResult.geminiRegion}`);
          else if (finalResult.googleRegion) geoParts.push(`Google: ${finalResult.googleRegion}`);
          const geo = geoParts.length ? geoParts.join(' · ') : '链路正常';
          addLog(`代理链路已恢复：${geo} · ${finalResult.latencyMs}ms`);
          if (state.settings.notifyOnRecovery) {
            sendWindowsNotification(
              'Antigravity 代理链路已恢复',
              `${geo} · 正常（${finalResult.latencyMs}ms）`,
              'info',
            );
          }
        } else if (manual || source === '网络切换复检') {
          const gInfo = finalResult.geminiRegion
            ? `Gemini=${finalResult.geminiRegion}(${finalResult.geminiAvailable ? '可用' : '不可用'})`
            : `Google=${finalResult.googleRegion || '?'}`;
          const extra = finalResult.mode === 'deep'
            ? ` · ${finalResult.ip || '?'} (${finalResult.country || '?'}) · ${gInfo} (HTTP ${finalResult.googleCode})`
            : ` · HTTP ${finalResult.statusCode}`;
          const prefix = source === '网络切换复检' ? '网络切换深度复检通过' : '手动检测通过';
          addLog(`${prefix}（${finalResult.latencyMs}ms${extra}）`);
        }

        state.prevPassed = true;
      }

      return state.lastCheck;
    } finally {
      state.checking = false;
      checkPromise = null;
      checkIsDeep = false;
    }
  })();

  return checkPromise;
}

function computeShouldMonitor() {
  const mode = state.settings.monitorMode;
  if (mode === 'off') return { active: false, reason: '已暂停自动巡检' };
  if (getEffectiveProbePort() <= 0) return { active: false, reason: '未启用代理' };
  if (mode === 'always') return { active: true, reason: '始终每 30 秒巡检' };
  if (state.taskState.activeTaskCount > 0) {
    return {
      active: true,
      reason: `任务运行中（${state.taskState.activeTaskCount} 个活跃会话）`,
    };
  }
  if (state.prevPassed === false && Date.now() - state.failedSinceAt < 600_000) {
    return { active: true, reason: '故障恢复等待中' };
  }
  return { active: false, reason: '任务空闲休眠中（0 外网请求）' };
}

function getStateSnapshot() {
  state.taskState = readTaskState();
  const mon = computeShouldMonitor();
  const needsRestart =
    state.activePort !== state.configuredPort &&
    (state.activePort > 0 || state.configuredPort > 0);
  return {
    activePort: state.activePort,
    configuredPort: state.configuredPort,
    configuredHttpProxy: state.configuredHttpProxy,
    effectivePort: getEffectiveProbePort(),
    needsRestart,
    restartScheduled: state.restartScheduled,
    checking: state.checking,
    monitorActive: mon.active,
    monitorStatusText: mon.reason,
    activeTaskCount: state.taskState.activeTaskCount,
    lastStop: state.taskState.lastStop,
    settings: state.settings,
    network: state.network,
    overlay: state.overlayStatus,
    lastCheck: state.lastCheck,
    lastDeep: state.lastDeep,
    failStreak: state.failStreak,
    localUiUrl: state.localUiUrl,
    logs: state.logs.slice(-40),
  };
}

function getOverlayPayload() {
  const port = getEffectiveProbePort();
  const lastCheck = state.lastCheck && state.lastCheck.port === port ? state.lastCheck : null;
  const deepCountry = state.lastDeep?.port === port
    ? (state.lastDeep.geminiRegion || state.lastDeep.googleRegion || state.lastDeep.country || '')
    : '';
  let status = 'checking';
  let detail = '等待代理连通性检测';

  if (port <= 0) {
    status = 'direct';
    detail = '当前为直连模式';
  } else if (lastCheck?.passed) {
    status = 'ok';
    detail = `链路正常 · ${lastCheck.latencyMs} ms`;
  } else if (lastCheck && !lastCheck.passed) {
    status = 'error';
    detail = lastCheck.failReason || '代理连通性检测未通过';
  }
  if (deepCountry && !detail.includes(deepCountry)) {
    detail += ` · 出口 ${deepCountry}`;
  }

  return {
    status,
    port,
    detail,
    country: deepCountry || '',
    checkedAt: lastCheck?.checkedAt || '',
    localUiUrl: state.localUiUrl || '',
  };
}

const cdpOverlay = new AntigravityCdpOverlay({
  isEnabled: () => state.settings.overlayEnabled,
  getPayload: getOverlayPayload,
  onStatus: (status) => { state.overlayStatus = status; },
});
cdpOverlay.start();

// ---------- Background Task Watcher & 30s Heartbeat ----------

let lastCheckTickAt = 0;
let networkSettleTimer = null;

function checkNetworkChange() {
  const curr = captureNetworkSnapshot();
  const prev = state.network;
  if (curr.signature === prev.signature && curr.online === prev.online) return;

  if (prev.online && !curr.online) {
    state.lastOnlineSignature = prev.signature;
    state.lastOnlineSummary = prev.summary;
    const changeText = `网络已断开（原：${prev.summary}）`;
    state.network = {
      ...curr,
      lastChangeAt: new Date().toISOString(),
      lastChangeText: changeText,
    };
    if (networkSettleTimer) {
      clearTimeout(networkSettleTimer);
      networkSettleTimer = null;
    }
    addLog(`检测到本地网络断开（原：${prev.summary}），等待重新连接…`);
    return;
  }

  if (curr.online && (!prev.online || curr.signature !== prev.signature)) {
    let changeText = '';
    if (!prev.online) {
      const prevTail = state.lastOnlineSummary && state.lastOnlineSummary !== curr.summary
        ? `（原：${state.lastOnlineSummary}）`
        : '';
      changeText = `网络已重连：${curr.summary}${prevTail}`;
    } else {
      changeText = `网络/热点切换：${prev.summary} → ${curr.summary}`;
    }
    state.network = {
      ...curr,
      lastChangeAt: new Date().toISOString(),
      lastChangeText: changeText,
    };
    state.lastOnlineSignature = curr.signature;
    state.lastOnlineSummary = curr.summary;
    state.recentNetworkChangeAt = Date.now();
    addLog(`检测到${changeText}`);

    if (
      state.settings.autoHandleNetworkChange &&
      state.settings.monitorMode !== 'off' &&
      getEffectiveProbePort() > 0
    ) {
      if (networkSettleTimer) clearTimeout(networkSettleTimer);
      networkSettleTimer = setTimeout(async () => {
        networkSettleTimer = null;
        if (shuttingDown) return;
        const flushRes = await flushWindowsDns();
        if (flushRes.ok) {
          addLog('已自动清理 Windows DNS 缓存，正在深度复检代理与地区…');
        } else {
          addLog(`自动清理 Windows DNS 缓存失败（${flushRes.error}），继续深度复检…`);
        }
        lastCheckTickAt = Date.now();
        await performCheck({ deep: true, manual: false, source: '网络切换复检' }).catch(() => {});
      }, 2500);
      networkSettleTimer.unref?.();
    }
  }
}

function syncTaskStateAndMaybeTrigger() {
  state.taskState = readTaskState();
  const errAt = Number(state.taskState.lastErrorAt || 0);
  if (errAt > 0 && errAt > state.lastHandledErrorAt) {
    state.lastHandledErrorAt = errAt;
    if (state.settings.monitorMode !== 'off' && getEffectiveProbePort() > 0) {
      addLog('检测到任务异常终止，立即深度复检代理与地区状态…');
      performCheck({ deep: true, manual: false, source: '任务报错复检' }).catch(() => {});
    }
  }
}

const heartbeatTicker = setInterval(() => {
  checkNetworkChange();
  syncTaskStateAndMaybeTrigger();
  const mon = computeShouldMonitor();
  if (!mon.active || state.checking) return;
  const intervalMs = (state.settings.intervalSec || 30) * 1000;
  if (Date.now() - lastCheckTickAt >= intervalMs) {
    lastCheckTickAt = Date.now();
    performCheck({ deep: false, manual: false, source: '30s巡检' }).catch(() => {});
  }
}, 3000);
heartbeatTicker.unref?.();

let runtimeWatcher = null;
try {
  runtimeWatcher = watch(RUNTIME_DIR, (_eventType, filename) => {
    if (filename === 'task-state.json') {
      syncTaskStateAndMaybeTrigger();
    }
  });
} catch {
  // polling covers it
}

// Cold-start auto-takeover & startup calibration
let coldStartAttempts = 0;
let coldStartRetryTimer = null;

async function tryColdStartAutoEnable() {
  if (shuttingDown) return;
  await refreshConfiguredEnv(true);
  if (getEffectiveProbePort() > 0 || state.settings.explicitlyDisabled) return;
  coldStartAttempts += 1;
  addLog(`未检测到代理环境变量，尝试自动探测本地代理端口（第 ${coldStartAttempts}/3 次）…`);
  const res = await runEnvHelper('enable', 0);
  await refreshConfiguredEnv(true);
  if (res?.ok && res?.port > 0) {
    addLog(`冷启动自动接管成功：已绑定 127.0.0.1:${res.port}（${res.source || '自动探测'}）`);
    if (state.settings.autoRestartOnEnvChange && state.activePort !== state.configuredPort) {
      triggerDetachedRestart(2);
    }
    return;
  }
  if (coldStartAttempts < 3 && !shuttingDown) {
    coldStartRetryTimer = setTimeout(() => {
      coldStartRetryTimer = null;
      tryColdStartAutoEnable().catch(() => {});
    }, 12000);
    coldStartRetryTimer.unref?.();
  } else {
    addLog('冷启动未探测到可用代理端口，保持直连待机（连接代理后可在面板一键启用）');
  }
}

const startupTimer = setTimeout(async () => {
  await refreshConfiguredEnv();
  const p = getEffectiveProbePort();
  if (p > 0) {
    lastCheckTickAt = Date.now();
    await performCheck({ deep: true, manual: false, source: '启动校准' });
  } else if (!state.settings.explicitlyDisabled) {
    await tryColdStartAutoEnable();
  }
}, 1500);
startupTimer.unref?.();

// ---------- MCP Tool Definitions & Handlers ----------

const TOOLS = [
  {
    name: 'open_proxy_guard',
    title: '代理守护',
    description:
      '打开 Antigravity 代理守护面板，查看当前生效代理端口、系统环境变量端口、任务期 30 秒巡检状态、出口 IP 与 Google 地区资格。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '代理守护' },
          { type: 'global', title: '代理守护' },
        ],
      },
    },
  },
  {
    name: 'pg_get_state',
    title: '读取代理守护状态',
    description: '获取代理守护实时状态快照（仅面板调用）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_check_now',
    title: '立即检测代理链路',
    description: '立即执行快速探活或深度检测（仅面板调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        deep: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_detect_port',
    title: '重新探测本地代理端口',
    description: '扫描系统代理与本地代理客户端监听端口（仅面板调用）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_apply_proxy',
    title: '应用代理环境变量开关',
    description: '启用或停用用户级 HTTP_PROXY 环境变量，并可按设置自动重启 Antigravity（仅面板调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        port: { type: 'number' },
        autoRestart: { type: 'boolean' },
      },
      required: ['enabled'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_update_settings',
    title: '更新代理守护设置',
    description: '更新巡检模式、自动重启开关与恢复通知设置（仅面板调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        monitorMode: { type: 'string', enum: ['task_only', 'always', 'off'] },
        intervalSec: { type: 'number' },
        autoRestartOnEnvChange: { type: 'boolean' },
        notifyOnRecovery: { type: 'boolean' },
        soundEnabled: { type: 'boolean' },
        overlayEnabled: { type: 'boolean' },
        autoHandleNetworkChange: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_refresh_network',
    title: '刷新 DNS 并深度复检',
    description: '刷新本机网卡快照、清理 Windows DNS 缓存并立即执行深度代理与地区检测（仅面板调用）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_restart_antigravity',
    title: '重启 Antigravity 使其生效',
    description: '调用独立脱离进程脚本平滑关闭并重启 Antigravity（仅面板调用）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_test_notification',
    title: '发送测试系统通知',
    description: '发送一条 Windows 系统通知测试弹窗（仅面板调用）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
];

async function executeTool(name, args = {}) {
  if (name === 'open_proxy_guard') {
    await refreshConfiguredEnv(false);
    if (!state.lastCheck && getEffectiveProbePort() > 0 && !state.checking) {
      performCheck({ deep: false, manual: false, source: '打开面板' }).catch(() => {});
    }
    const snap = getStateSnapshot();
    const lc = snap.lastCheck;
    const summary = [
      `Antigravity 进程当前代理端口: ${snap.activePort || '直连'}`,
      `系统用户级配置端口: ${snap.configuredPort || '未配置'}`,
      snap.needsRestart ? '提示: 已修改配置但尚未重启 Antigravity，需重启后生效。' : '状态: 进程与环境配置一致。',
      `主窗口浮层: ${snap.overlay?.message || '等待 CDP 探测'}`,
      `本地网络: ${snap.network?.summary || '未知'}`,
      `离线备用面板: ${snap.localUiUrl || '启动中'}`,
      `巡检模式: ${snap.settings.monitorMode} (${snap.monitorStatusText})`,
      lc
        ? `最近检测: ${lc.passed ? '通过' : `不通过 (${lc.failReason})`} · ${lc.latencyMs}ms`
        : '最近检测: 尚无记录',
    ].join('\n');
    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_get_state') {
    await refreshConfiguredEnv(false);
    const snap = getStateSnapshot();
    return {
      content: [{ type: 'text', text: JSON.stringify({ activePort: snap.activePort, configuredPort: snap.configuredPort }) }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_check_now') {
    const deep = Boolean(args?.deep);
    lastCheckTickAt = Date.now();
    await performCheck({ deep, manual: true, source: deep ? '手动深度检测' : '手动探活' });
    const snap = getStateSnapshot();
    return {
      content: [{ type: 'text', text: snap.lastCheck?.passed ? '检测通过' : (snap.lastCheck?.failReason || '检测不通过') }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_detect_port') {
    const det = await runEnvHelper('detect');
    if (det.foundPort > 0) {
      addLog(`探测到可用端口 127.0.0.1:${det.foundPort}（${det.source}，出口 ${det.exitCountry || '未知'}）`);
    } else {
      addLog('未探测到可用的代理端口（请检查代理软件是否已连接）');
    }
    const snap = getStateSnapshot();
    snap.lastDetect = det;
    return {
      content: [{ type: 'text', text: det.foundPort > 0 ? `探测到端口 ${det.foundPort}` : '未探测到可用端口' }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_apply_proxy') {
    const enabled = Boolean(args?.enabled);
    const portArg = Number(args?.port || 0);
    const res = await runEnvHelper(enabled ? 'enable' : 'disable', portArg);
    await refreshConfiguredEnv(true);
    if (res?.ok) {
      state.settings.explicitlyDisabled = !enabled;
      saveSettings(state.settings);
    }
    addLog(res?.message || (enabled ? '已尝试启用代理' : '已尝试停用代理'));

    const wantsRestart =
      typeof args?.autoRestart === 'boolean'
        ? args.autoRestart
        : state.settings.autoRestartOnEnvChange;

    let restarted = false;
    if (res?.ok && (res?.changed || state.activePort !== state.configuredPort) && wantsRestart) {
      restarted = triggerDetachedRestart(2);
    }

    const snap = getStateSnapshot();
    snap.lastApply = { ...res, restarted };
    return {
      content: [{ type: 'text', text: res?.message || '操作完成' }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_update_settings') {
    const next = { ...state.settings };
    if (['task_only', 'always', 'off'].includes(args?.monitorMode)) {
      next.monitorMode = args.monitorMode;
    }
    if (args?.intervalSec !== undefined) {
      next.intervalSec = Math.max(15, Math.min(300, Number(args.intervalSec) || 30));
    }
    if (typeof args?.autoRestartOnEnvChange === 'boolean') {
      next.autoRestartOnEnvChange = args.autoRestartOnEnvChange;
    }
    if (typeof args?.notifyOnRecovery === 'boolean') {
      next.notifyOnRecovery = args.notifyOnRecovery;
    }
    if (typeof args?.soundEnabled === 'boolean') {
      next.soundEnabled = args.soundEnabled;
    }
    if (typeof args?.overlayEnabled === 'boolean') {
      next.overlayEnabled = args.overlayEnabled;
    }
    if (typeof args?.autoHandleNetworkChange === 'boolean') {
      next.autoHandleNetworkChange = args.autoHandleNetworkChange;
    }
    state.settings = next;
    saveSettings(next);
    if (typeof args?.overlayEnabled === 'boolean') {
      await cdpOverlay.tick();
    }
    addLog(`设置已更新：巡检=${next.monitorMode}，改变量自动重启=${next.autoRestartOnEnvChange}，提示音=${next.soundEnabled ? '开' : '关'}，主窗口浮层=${next.overlayEnabled ? '开' : '关'}，切网自动清DNS=${next.autoHandleNetworkChange ? '开' : '关'}`);
    const snap = getStateSnapshot();
    return {
      content: [{ type: 'text', text: '设置已保存' }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_refresh_network') {
    const prev = state.network;
    const curr = captureNetworkSnapshot();
    if (curr.signature !== prev.signature || curr.online !== prev.online) {
      const changeText = curr.online
        ? `网络刷新变化：${prev.summary} → ${curr.summary}`
        : `网络已断开（原：${prev.summary}）`;
      state.network = {
        ...curr,
        lastChangeAt: new Date().toISOString(),
        lastChangeText: changeText,
      };
      if (curr.online) {
        state.lastOnlineSignature = curr.signature;
        state.lastOnlineSummary = curr.summary;
        state.recentNetworkChangeAt = Date.now();
      }
      addLog(`检测到${changeText}`);
    } else {
      state.network = {
        ...curr,
        lastChangeAt: prev.lastChangeAt || '',
        lastChangeText: prev.lastChangeText || '',
      };
    }

    const flushRes = await flushWindowsDns();
    if (flushRes.ok) {
      addLog('手动清理 Windows DNS 缓存成功');
    } else {
      addLog(`手动清理 Windows DNS 缓存失败：${flushRes.error}`);
    }

    lastCheckTickAt = Date.now();
    await performCheck({ deep: true, manual: true, source: '清DNS复检' });
    const snap = getStateSnapshot();
    const checkSummary = snap.lastCheck?.passed
      ? `检测通过 (${snap.lastCheck.latencyMs}ms)`
      : (snap.lastCheck?.failReason || '检测不通过');
    return {
      content: [{ type: 'text', text: `${flushRes.ok ? '已清 DNS 缓存' : '清 DNS 失败'} · ${checkSummary}` }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_restart_antigravity') {
    const ok = triggerDetachedRestart(2);
    const snap = getStateSnapshot();
    return {
      content: [{ type: 'text', text: ok ? 'Antigravity 将在 2 秒后自动重启' : '重启触发失败' }],
      structuredContent: snap,
    };
  }

  if (name === 'pg_test_notification') {
    const res = await sendWindowsNotification(
      'Antigravity 代理守护 · 测试通知',
      `通知与提示音通道正常，当前配置端口：${state.configuredPort || '未配置'}`,
      'info',
    );
    if (res.ok) {
      addLog(`已发送测试系统通知（${res.output || 'OK'}）`);
    }
    const snap = getStateSnapshot();
    return {
      content: [{ type: 'text', text: res.ok ? '已发送测试通知' : `测试通知失败: ${res.error}` }],
      structuredContent: snap,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

// ---------- Loopback Local Fallback UI Server ----------

const LOCAL_API_TOOLS = new Set([
  'pg_get_state',
  'pg_check_now',
  'pg_detect_port',
  'pg_apply_proxy',
  'pg_update_settings',
  'pg_restart_antigravity',
  'pg_test_notification',
  'pg_refresh_network',
]);

let localUiServer = null;

function readRequestBody(req, maxBytes = 65536) {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        rejectPromise(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectPromise);
  });
}

function tryListenLocalUi(server, port) {
  return new Promise((resolvePromise) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      resolvePromise({ ok: false, err });
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolvePromise({ ok: true, port: addr && typeof addr === 'object' ? addr.port : port });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function startLocalUiServer() {
  let actualPort = 0;
  const server = http.createServer(async (req, res) => {
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
      return;
    }

    const reqPath = String(req.url || '/').split('?')[0];
    const method = String(req.method || 'GET').toUpperCase();

    if (reqPath === '/' || reqPath === '/index.html') {
      if (method !== 'GET') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }
      try {
        const html = readFileSync(UI_HTML_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to read UI: ${err?.message || err}`);
      }
      return;
    }

    if (reqPath === '/favicon.svg') {
      if (method !== 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      try {
        const svg = readFileSync(ASSETS_LOGO_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(svg);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    if (reqPath === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (reqPath === '/api/health') {
      if (method !== 'GET') {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({
        ok: true,
        localUiUrl: state.localUiUrl,
        activePort: state.activePort,
        configuredPort: state.configuredPort,
      }));
      return;
    }

    if (reqPath === '/api/tool') {
      if (method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }
      if (req.headers['x-proxy-guard'] !== '1') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Missing required header' }));
        return;
      }
      if (req.headers.origin !== undefined) {
        const origin = String(req.headers.origin || '').toLowerCase();
        if (origin !== `http://127.0.0.1:${actualPort}` && origin !== `http://localhost:${actualPort}`) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
          return;
        }
      }
      let payload;
      try {
        const raw = await readRequestBody(req, 65536);
        payload = JSON.parse(raw || '{}');
      } catch (err) {
        res.writeHead(err?.message === 'Request body too large' ? 413 : 400, {
          'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Invalid JSON' }));
        return;
      }
      const toolName = String(payload?.name || '');
      if (!LOCAL_API_TOOLS.has(toolName)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: `Forbidden tool: ${toolName}` }));
        return;
      }
      try {
        const result = await executeTool(toolName, payload?.arguments || {});
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  });

  const candidates = [];
  for (let i = 0; i < 10; i += 1) candidates.push(LOCAL_UI_DEFAULT_PORT + i);
  candidates.push(0);

  for (const candidatePort of candidates) {
    const res = await tryListenLocalUi(server, candidatePort);
    if (res.ok && res.port > 0) {
      actualPort = res.port;
      localUiServer = server;
      server.unref?.();
      state.localUiUrl = `http://127.0.0.1:${actualPort}`;
      try {
        mkdirSync(RUNTIME_DIR, { recursive: true });
        writeFileSync(LOCAL_UI_URL_PATH, state.localUiUrl, 'utf8');
      } catch {}
      addLog(`离线备用面板已就绪：${state.localUiUrl}`);
      return;
    }
  }
  try { server.close(); } catch {}
}

// ---------- JSON-RPC Stdio Transport ----------

let framingMode = 'line';
let rawBuffer = Buffer.alloc(0);
let shuttingDown = false;

function writeJsonRpc(payload, mode = framingMode) {
  const serialized = JSON.stringify(payload);
  if (mode === 'lsp') {
    const len = Buffer.byteLength(serialized, 'utf8');
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${serialized}`);
  } else {
    process.stdout.write(`${serialized}\n`);
  }
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  if (!hasId) return null;

  const id = msg.id;
  const method = String(msg.method || '');

  if (method === 'initialize') {
    const requested = String(msg.params?.protocolVersion || '').trim();
    const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requested)
      ? requested
      : DEFAULT_MCP_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: 'proxy-guard-monitor',
          version: '1.1.0',
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = String(msg.params?.name || '');
    const toolArgs = msg.params?.arguments || {};
    try {
      const result = await executeTool(toolName, toolArgs);
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
        },
      };
    }
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: APP_URI,
            name: 'Proxy Guard Panel',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      },
    };
  }

  if (method === 'resources/templates/list') {
    return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
  }

  if (method === 'resources/read') {
    const uri = String(msg.params?.uri || '');
    if (uri !== APP_URI) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown resource URI: ${uri}` },
      };
    }
    try {
      const html = readFileSync(UI_HTML_PATH, 'utf8');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: `Failed to read UI: ${err?.message || err}` },
      };
    }
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

async function dispatchPayload(parsed, mode) {
  if (Array.isArray(parsed)) {
    const out = [];
    for (const item of parsed) {
      const r = await handleJsonRpcMessage(item);
      if (r) out.push(r);
    }
    if (out.length > 0) writeJsonRpc(out, mode);
    return;
  }
  const resp = await handleJsonRpcMessage(parsed);
  if (resp) writeJsonRpc(resp, mode);
}

function drainInput() {
  while (rawBuffer.length > 0) {
    const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('utf8');
    if (/^Content-Length:/i.test(preview.trimStart())) {
      framingMode = 'lsp';
      const sepIdx = rawBuffer.indexOf('\r\n\r\n');
      const lfIdx = sepIdx < 0 ? rawBuffer.indexOf('\n\n') : -1;
      const hdrEnd = sepIdx >= 0 ? sepIdx : lfIdx;
      const sepLen = sepIdx >= 0 ? 4 : 2;
      if (hdrEnd < 0) return;

      const hdrStr = rawBuffer.subarray(0, hdrEnd).toString('utf8');
      const m = hdrStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        rawBuffer = rawBuffer.subarray(hdrEnd + sepLen);
        continue;
      }
      const contentLen = Number(m[1]);
      const totalLen = hdrEnd + sepLen + contentLen;
      if (rawBuffer.length < totalLen) return;

      const body = rawBuffer.subarray(hdrEnd + sepLen, totalLen).toString('utf8');
      rawBuffer = rawBuffer.subarray(totalLen);
      try {
        dispatchPayload(JSON.parse(body), 'lsp');
      } catch {
        // ignore malformed frame
      }
      continue;
    }

    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx < 0) return;
    const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      dispatchPayload(JSON.parse(line), framingMode);
    } catch {
      // ignore non-json line
    }
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeatTicker);
  clearTimeout(startupTimer);
  if (coldStartRetryTimer) {
    clearTimeout(coldStartRetryTimer);
    coldStartRetryTimer = null;
  }
  if (networkSettleTimer) {
    clearTimeout(networkSettleTimer);
    networkSettleTimer = null;
  }
  try { localUiServer?.close(); } catch {}
  try { unlinkSync(LOCAL_UI_URL_PATH); } catch {}
  try { runtimeWatcher?.close(); } catch {}
  let shutdownTimeout;
  try {
    await Promise.race([
      cdpOverlay.stop(),
      new Promise((resolvePromise) => {
        shutdownTimeout = setTimeout(resolvePromise, 800);
      }),
    ]);
  } catch {}
  if (shutdownTimeout) clearTimeout(shutdownTimeout);
  process.exit(0);
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
  drainInput();
});

process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.resume();
startLocalUiServer().catch(() => {});