/**
 * proxy-guard thin MCP App bridge (zero external dependencies, Node v24+).
 *
 * - Keeps the standalone `daemon.mjs` running independently of Antigravity.
 * - Forwards all MCP tool calls to `http://127.0.0.1:<port>/api/tool`.
 * - Serves `ui://proxy-guard/app.html` directly from disk.
 * - Exiting Antigravity does NOT kill the background daemon or clear Gemini PAC.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(process.env.PROXY_GUARD_ROOT || dirname(SCRIPT_DIR));
const RUNTIME_DIR = join(PLUGIN_ROOT, '.runtime');
const DAEMON_JSON_PATH = join(RUNTIME_DIR, 'daemon.json');
const DAEMON_SCRIPT_PATH = join(SCRIPT_DIR, 'daemon.mjs');
const UI_HTML_PATH = join(PLUGIN_ROOT, 'ui', 'app.html');
const LOCAL_UI_DEFAULT_PORT = Number(process.env.PROXY_GUARD_LOCAL_UI_PORT) || 24580;

const APP_URI = 'ui://proxy-guard/app.html';
const SUPPORTED_MCP_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_MCP_VERSION = '2025-03-26';

function parsePortFromProxyUrl(url) {
  if (!url) return 0;
  const m = String(url).match(/:(\d{2,5})\s*$/);
  return m ? Number(m[1]) : 0;
}

const ACTIVE_PORT = parsePortFromProxyUrl(
  process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy,
);

const TOOLS = [
  {
    name: 'open_proxy_guard',
    title: '代理守护',
    description:
      '打开 Antigravity 代理守护面板，查看当前生效代理端口、系统环境变量端口、任务期 30 秒巡检状态、出口 IP 与 Google 地区资格。',
    inputSchema: { type: 'object', properties: {} },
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
      properties: { deep: { type: 'boolean' } },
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
    description: '更新巡检模式、自动重启、PAC 分流、开机自启与通知设置（仅面板调用）。',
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
        pacEnabled: { type: 'boolean' },
        autoStartDaemon: { type: 'boolean' },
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
  {
    name: 'pg_proc_proxy',
    title: '控制进程级局部代理扩展',
    description: '启停或查询可选的 addons/proc-proxy/ 进程级局部代理（仅面板调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'status'] },
      },
      required: ['action'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'pg_shutdown_daemon',
    title: '退出后台守护服务',
    description: '停止独立后台守护进程并自动清理系统 PAC（仅面板调用）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
];

function readDaemonUrlFromDisk() {
  if (process.env.PROXY_GUARD_LOCAL_UI_PORT) {
    return `http://127.0.0.1:${LOCAL_UI_DEFAULT_PORT}`;
  }
  try {
    if (existsSync(DAEMON_JSON_PATH)) {
      const info = JSON.parse(readFileSync(DAEMON_JSON_PATH, 'utf8'));
      if (info?.url && /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(info.url)) {
        return info.url;
      }
    }
  } catch {}
  return `http://127.0.0.1:${LOCAL_UI_DEFAULT_PORT}`;
}

function checkHealth(baseUrl, timeoutMs = 1000) {
  return new Promise((resolvePromise) => {
    try {
      const req = http.get(`${baseUrl}/api/health`, { timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolvePromise(Boolean(res.statusCode === 200 && j?.ok));
          } catch {
            resolvePromise(false);
          }
        });
      });
      req.on('error', () => resolvePromise(false));
      req.on('timeout', () => { req.destroy(); resolvePromise(false); });
    } catch {
      resolvePromise(false);
    }
  });
}

let daemonLaunchInFlight = null;

async function ensureDaemonUrl() {
  const initialUrl = readDaemonUrlFromDisk();
  if (await checkHealth(initialUrl, 700)) return initialUrl;

  if (daemonLaunchInFlight) return daemonLaunchInFlight;

  daemonLaunchInFlight = (async () => {
    try {
      const child = spawn(process.execPath, [DAEMON_SCRIPT_PATH], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          PROXY_GUARD_ROOT: PLUGIN_ROOT,
        },
      });
      child.unref();

      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 200));
        const candidate = readDaemonUrlFromDisk();
        if (await checkHealth(candidate, 600)) return candidate;
      }
      throw new Error('无法连接到 Proxy Guard 独立后台守护进程');
    } finally {
      daemonLaunchInFlight = null;
    }
  })();

  return daemonLaunchInFlight;
}

function postDaemonTool(baseUrl, name, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const u = new URL(`${baseUrl}/api/tool`);
    const body = JSON.stringify({ name, arguments: args || {} });
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname,
        method: 'POST',
        timeout: 30000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
          'X-Proxy-Guard': '1',
          'X-Antigravity-Active-Port': String(ACTIVE_PORT),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const data = JSON.parse(text);
            if (res.statusCode !== 200 || !data?.ok) {
              rejectPromise(new Error(data?.error || `HTTP ${res.statusCode}`));
              return;
            }
            resolvePromise(data.result);
          } catch {
            rejectPromise(new Error(`Invalid daemon response (HTTP ${res.statusCode})`));
          }
        });
      },
    );
    req.on('error', rejectPromise);
    req.on('timeout', () => {
      req.destroy();
      rejectPromise(new Error('Daemon tool call timeout'));
    });
    req.write(body);
    req.end();
  });
}

// ---------- JSON-RPC Stdio Transport ----------

let framingMode = 'line';
let rawBuffer = Buffer.alloc(0);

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
    // Handshake with standalone daemon in the background (non-blocking)
    ensureDaemonUrl().catch(() => {});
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
          version: '2.0.0',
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
      const daemonUrl = await ensureDaemonUrl();
      const result = await postDaemonTool(daemonUrl, toolName, toolArgs);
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
      } catch {}
      continue;
    }

    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx < 0) return;
    const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      dispatchPayload(JSON.parse(line), framingMode);
    } catch {}
  }
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
  drainInput();
});

// Thin bridge exits cleanly without killing standalone daemon.mjs
const exitClean = () => process.exit(0);
process.stdin.on('end', exitClean);
process.stdin.on('close', exitClean);
process.on('SIGTERM', exitClean);
process.on('SIGINT', exitClean);
process.stdin.resume();
