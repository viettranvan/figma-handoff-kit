import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConnectTarget } from './connect.js';
import { createMcpHandler } from './mcp.js';
import { createMcpStore, loadMcpProjects } from './mcp-store.js';

const ALLOWED_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;
const SAFE_SSH_TARGET_RE = /^[a-zA-Z0-9._@-]+$/;
const CLI_ENTRY = fileURLToPath(new URL('./figma-export.js', import.meta.url));
const UI_HTML_PATH = fileURLToPath(new URL('./browse-ui.html', import.meta.url));

function tokensMatch(expected, actual) {
  if (typeof actual !== 'string' || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function hasSshAlias(alias, sshConfigPath = join(homedir(), '.ssh', 'config')) {
  if (!existsSync(sshConfigPath)) return false;
  const text = readFileSync(sshConfigPath, 'utf8');
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*Host\\s+[^\\r\\n#]*\\b${escaped}\\b`, 'm').test(text);
}

export function parseFrameMarkdown(text) {
  const raw = String(text || '');
  const sepIdx = raw.indexOf('\n\n');
  const headerBlock = sepIdx >= 0 ? raw.slice(0, sepIdx) : raw;
  let body = sepIdx >= 0 ? raw.slice(sepIdx + 2) : '';

  const metadata = {
    name: '',
    project: '',
    document: '',
    nodeId: '',
    path: '',
    availableFiles: [],
    originalScreenshot: '',
    returnedScreenshot: '',
    screenshotNote: '',
    specNote: ''
  };

  for (const line of headerBlock.split('\n')) {
    if (line.startsWith('# ')) metadata.name = line.slice(2).trim();
    else if (line.startsWith('- Project: ')) metadata.project = line.slice(11).trim();
    else if (line.startsWith('- Document: ')) metadata.document = line.slice(12).trim();
    else if (line.startsWith('- Node ID: ')) metadata.nodeId = line.slice(11).trim();
    else if (line.startsWith('- Path: ')) metadata.path = line.slice(8).trim();
    else if (line.startsWith('- Files: ')) {
      const val = line.slice(9).trim();
      metadata.availableFiles = val && val !== 'none' ? val.split(',').map(s => s.trim()).filter(Boolean) : [];
    } else if (line.startsWith('- Original screenshot: ')) metadata.originalScreenshot = line.slice(23).trim();
    else if (line.startsWith('- Returned screenshot: ')) metadata.returnedScreenshot = line.slice(23).trim();
    else if (line.startsWith('- Screenshot note: ')) metadata.screenshotNote = line.slice(19).trim();
    else if (line.startsWith('- Spec note: ')) metadata.specNote = line.slice(13).trim();
  }

  let jsonData = null;
  const marker = '\n\n## JSON Specs\n```json\n';
  const markerIdx = body.lastIndexOf(marker);
  if (markerIdx >= 0 && body.endsWith('\n```')) {
    const jsonCandidate = body.slice(markerIdx + marker.length, -4);
    try {
      jsonData = JSON.parse(jsonCandidate);
      body = body.slice(0, markerIdx);
    } catch { /* leave body intact if trailing section wasn't JSON */ }
  }

  const specMd = body === '_No spec.md found in this folder._' ? '' : body;
  return { metadata, specMd, jsonData };
}

export function createSshMcpClient({ sshArgs, command = 'ssh', spawnFn = spawn, timeoutMs = 30000 }) {
  let proc = null;
  let nextId = 1;
  let buffer = '';
  let initPromise = null;
  const pending = new Map();

  const rejectAll = reason => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  };

  function sendRaw(msg) {
    if (!proc || !proc.stdin || proc.killed || proc.exitCode !== null) {
      throw new Error('MCP transport is not running');
    }
    proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  function request(method, params) {
    return new Promise((resolveReq, rejectReq) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      try {
        sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        rejectReq(err);
      }
    });
  }

  async function ensureConnected() {
    if (proc && proc.exitCode === null && !proc.killed && initPromise) {
      return initPromise;
    }
    initPromise = (async () => {
      buffer = '';
      let stderrTail = '';
      proc = spawnFn(command, sshArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', chunk => {
        stderrTail = (stderrTail + chunk).slice(-2000);
      });
      proc.stdout.on('data', chunk => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let parsed;
          try { parsed = JSON.parse(line); } catch { continue; }
          if (parsed.id !== undefined && pending.has(parsed.id)) {
            const entry = pending.get(parsed.id);
            pending.delete(parsed.id);
            clearTimeout(entry.timer);
            if (parsed.error) entry.reject(new Error(parsed.error.message || 'MCP error'));
            else entry.resolve(parsed.result);
          }
        }
      });
      proc.once('error', err => {
        initPromise = null;
        rejectAll(`MCP process failed: ${err.message}`);
      });
      proc.once('close', code => {
        initPromise = null;
        if (pending.size) {
          const detail = stderrTail.trim();
          rejectAll(`MCP connection closed (code ${code})${detail ? `: ${detail}` : ''}`);
        }
      });
      await request('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'figma-handoff-browse' } });
      sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    })();
    return initPromise;
  }

  async function callTool(name, args = {}) {
    await ensureConnected();
    let result;
    try {
      result = await request('tools/call', { name, arguments: args });
    } catch (err) {
      // Retry once if the persistent SSH connection dropped between requests.
      if (!proc || proc.exitCode !== null || /closed|not running/i.test(err.message)) {
        initPromise = null;
        await ensureConnected();
        result = await request('tools/call', { name, arguments: args });
      } else {
        throw err;
      }
    }
    if (result?.isError) {
      throw new Error(result.content?.[0]?.text || `Tool ${name} failed`);
    }
    return result;
  }

  function close() {
    initPromise = null;
    rejectAll('Browse server closed');
    if (proc && proc.exitCode === null) {
      try { proc.kill('SIGTERM'); } catch {}
    }
    proc = null;
  }

  return { callTool, close };
}

export function createInProcessMcpClient({ dirs = [], srsDirs = [], configPath = null, projectFilters = [] }) {
  const projects = loadMcpProjects({ dirs, srsDirs, configPath, projectFilters });
  const store = createMcpStore({ projects });
  const { handleMessage } = createMcpHandler(store, { version: 'local' });
  let nextId = 1;

  async function callTool(name, args = {}) {
    const resp = await handleMessage({
      jsonrpc: '2.0',
      id: nextId++,
      method: 'tools/call',
      params: { name, arguments: args }
    });
    if (resp?.error) throw new Error(resp.error.message || 'MCP error');
    if (resp?.result?.isError) throw new Error(resp.result.content?.[0]?.text || `Tool ${name} failed`);
    return resp.result;
  }

  return { callTool, close() {} };
}

async function callJsonTool(client, name, args) {
  const result = await client.callTool(name, args);
  const text = result?.content?.[0]?.text;
  if (!text) throw new Error(`Empty response from ${name}`);
  return JSON.parse(text);
}

async function fetchFullTree(client, { project, document, query }) {
  const first = await callJsonTool(client, 'list_tree', {
    ...(project ? { project } : {}),
    ...(document ? { document } : {}),
    ...(query ? { query } : {}),
    limit: 1000,
    offset: 0
  });
  if (!first.truncated || first.nodes.length >= first.totalMatched) {
    return first;
  }

  // Paginate via offset when supported; fall back to per-root subtrees for older servers.
  const collected = [...first.nodes];
  let offset = first.nodes.length;
  let offsetSupported = true;
  while (collected.length < first.totalMatched) {
    const page = await callJsonTool(client, 'list_tree', {
      ...(project ? { project } : {}),
      ...(document ? { document } : {}),
      ...(query ? { query } : {}),
      limit: 1000,
      offset
    });
    if (!page.nodes.length || (page.nodes[0]?.path === first.nodes[0]?.path && page.nodes[0]?.documentId === first.nodes[0]?.documentId)) {
      offsetSupported = false;
      break;
    }
    collected.push(...page.nodes);
    offset += page.nodes.length;
  }

  if (offsetSupported) {
    return { ...first, nodes: collected, returned: collected.length, truncated: false };
  }

  const roots = await callJsonTool(client, 'list_tree', {
    ...(project ? { project } : {}),
    ...(document ? { document } : {}),
    depth: 0,
    limit: 1000
  });
  const byKey = new Map();
  for (const rootNode of roots.nodes) {
    const sub = await callJsonTool(client, 'list_tree', {
      ...(project ? { project } : {}),
      document: rootNode.documentId,
      nodeId: rootNode.nodeId,
      ...(query ? { query } : {}),
      limit: 1000
    });
    for (const node of sub.nodes) byKey.set(`${node.documentId}:${node.path}`, node);
  }
  const nodes = [...byKey.values()];
  return { ...first, nodes, returned: nodes.length, truncated: nodes.length < first.totalMatched };
}

export function extractFrameBounds(parsed) {
  const spec = parsed?.jsonData?.['spec.json'];
  const raw = spec?.bounds && typeof spec.bounds === 'object' ? spec.bounds : spec;
  let width = Number(raw?.width);
  let height = Number(raw?.height);
  const x = Number.isFinite(Number(raw?.x)) ? Number(raw.x) : 0;
  const y = Number.isFinite(Number(raw?.y)) ? Number(raw.y) : 0;

  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    const m = /\((\d+)x(\d+)\)/.exec(parsed?.metadata?.originalScreenshot || '');
    if (m) {
      if (!Number.isFinite(width) || width <= 0) width = Number(m[1]);
      if (!Number.isFinite(height) || height <= 0) height = Number(m[2]);
    }
  }

  return {
    nodeId: parsed?.metadata?.nodeId || '',
    path: parsed?.metadata?.path || '',
    bounds: Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
      ? { x, y, width, height }
      : null,
    originalScreenshot: parsed?.metadata?.originalScreenshot || ''
  };
}

export function createBrowseServer({
  client,
  modeLabel = 'SSH MCP',
  targetLabel = '',
  browseToken = randomBytes(24).toString('base64url'),
  dev = false,
  uiHtml = dev ? null : readFileSync(UI_HTML_PATH, 'utf8')
}) {
  const boundsCache = new Map();
  const renderHtml = html => html
    .replace('__BROWSE_CONFIG_JSON__', () => JSON.stringify({
      token: browseToken,
      mode: modeLabel,
      target: targetLabel
    }).replace(/</g, '\\u003c'));

  const renderedHtml = dev ? null : renderHtml(uiHtml);

  const server = createServer(async (req, res) => {
    const sendJson = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };

    const host = String(req.headers.host || '');
    if (!ALLOWED_HOST.test(host)) return sendJson(403, { error: 'Forbidden host' });
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const allowedOrigin = `http://${host}`;
      if (origin !== allowedOrigin) return sendJson(403, { error: 'Forbidden origin' });
    }
    if (req.method !== 'GET') return sendJson(405, { error: 'Method not allowed' });

    const reqUrl = new URL(req.url, `http://${host}`);
    if (reqUrl.pathname === '/') {
      let html = renderedHtml;
      if (dev) {
        try { html = renderHtml(readFileSync(UI_HTML_PATH, 'utf8')); }
        catch { return sendJson(500, { error: 'Could not read browse-ui.html. Save the file and reload.' }); }
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(html);
      return;
    }

    if (!reqUrl.pathname.startsWith('/api/')) return sendJson(404, { error: 'Not found' });
    if (!tokensMatch(browseToken, req.headers['x-browse-token'])) {
      return sendJson(401, { error: 'Unauthorized: missing or invalid browse token' });
    }

    const q = key => {
      const v = reqUrl.searchParams.get(key);
      return v && v.trim() ? v.trim() : undefined;
    };

    try {
      if (reqUrl.pathname === '/api/projects') {
        return sendJson(200, { projects: await callJsonTool(client, 'list_projects', {}) });
      }
      if (reqUrl.pathname === '/api/tree') {
        return sendJson(200, await fetchFullTree(client, {
          project: q('project'),
          document: q('document'),
          query: q('query')
        }));
      }
      if (reqUrl.pathname === '/api/frame') {
        const pathOrId = q('path_or_id');
        if (!pathOrId) return sendJson(400, { error: 'path_or_id is required' });
        const project = q('project');
        const document = q('document');
        const includeJson = reqUrl.searchParams.get('include_json') !== '0';
        const maxSpecChars = Number(q('max_spec_chars')) || 120000;
        const [frameRes, notesData] = await Promise.all([
          client.callTool('get_frame', {
            ...(project ? { project } : {}),
            path_or_id: pathOrId,
            ...(document ? { document } : {}),
            include_screenshot: false,
            include_json: includeJson,
            max_spec_chars: maxSpecChars
          }),
          callJsonTool(client, 'get_flow_notes', {
            ...(project ? { project } : {}),
            path_or_id: pathOrId,
            ...(document ? { document } : {})
          }).catch(() => ({ hasFlowNotes: false, flowNotes: null, ancestorNotes: [] }))
        ]);
        const parsed = parseFrameMarkdown(frameRes?.content?.[0]?.text || '');
        const cacheKey = `${project || ''}:${document || ''}:${parsed.metadata.path || pathOrId}`;
        boundsCache.set(cacheKey, extractFrameBounds(parsed));
        return sendJson(200, { ...parsed, flowNotes: notesData });
      }
      if (reqUrl.pathname === '/api/canvas/bounds') {
        const items = [];
        let offset = 0;
        try {
          while (offset !== null) {
            const page = await callJsonTool(client, 'list_canvas_bounds', {
              project: q('project'), document: q('document'), scope: q('scope'), offset
            });
            items.push(...page.items);
            if (page.nextOffset !== null && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset)) {
              throw new Error('Invalid Canvas bounds pagination');
            }
            offset = page.nextOffset;
          }
        } catch (error) {
          if (/Unknown tool: list_canvas_bounds/.test(error.message)) return sendJson(200, { supported: false });
          throw error;
        }
        return sendJson(200, { supported: true, items });
      }
      if (reqUrl.pathname === '/api/frame/bounds') {
        const pathOrId = q('path_or_id');
        if (!pathOrId) return sendJson(400, { error: 'path_or_id is required' });
        const project = q('project');
        const document = q('document');
        const cacheKey = `${project || ''}:${document || ''}:${pathOrId}`;
        if (boundsCache.has(cacheKey)) {
          return sendJson(200, boundsCache.get(cacheKey));
        }
        const frameRes = await client.callTool('get_frame', {
          ...(project ? { project } : {}),
          path_or_id: pathOrId,
          ...(document ? { document } : {}),
          include_screenshot: false,
          include_json: true,
          max_spec_chars: 1000
        });
        const parsed = parseFrameMarkdown(frameRes?.content?.[0]?.text || '');
        const summary = extractFrameBounds(parsed);
        boundsCache.set(cacheKey, summary);
        if (summary.path && summary.path !== pathOrId) {
          boundsCache.set(`${project || ''}:${document || ''}:${summary.path}`, summary);
        }
        return sendJson(200, summary);
      }
      if (reqUrl.pathname === '/api/frame/image') {
        const pathOrId = q('path_or_id');
        if (!pathOrId) return sendJson(400, { error: 'path_or_id is required' });
        const project = q('project');
        const document = q('document');
        const mode = q('mode') === 'original' ? 'original' : 'preview';
        const frameRes = await client.callTool('get_frame', {
          ...(project ? { project } : {}),
          path_or_id: pathOrId,
          ...(document ? { document } : {}),
          include_screenshot: mode,
          include_json: false,
          max_spec_chars: 1000
        });
        const img = frameRes?.content?.find(c => c.type === 'image');
        if (!img?.data) return sendJson(404, { error: 'Screenshot unavailable for this node' });
        const parsed = parseFrameMarkdown(frameRes?.content?.[0]?.text || '');
        const bytes = Buffer.from(img.data, 'base64');
        res.writeHead(200, {
          'Content-Type': img.mimeType || 'image/jpeg',
          'Content-Length': bytes.length,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          ...(parsed.metadata.screenshotNote ? { 'X-Screenshot-Note': parsed.metadata.screenshotNote.replace(/[\r\n]/g, ' ') } : {})
        });
        res.end(bytes);
        return;
      }
      if (reqUrl.pathname === '/api/design-system') {
        const project = q('project');
        const component = q('component');
        const query = q('query');
        const includeFonts = reqUrl.searchParams.get('include_fonts') === '1';
        const limit = q('limit') ? Number(q('limit')) : undefined;
        const offset = q('offset') ? Number(q('offset')) : undefined;
        return sendJson(200, await callJsonTool(client, 'get_design_system', {
          ...(project ? { project } : {}),
          ...(component ? { component } : {}),
          ...(query ? { query } : {}),
          include_fonts: includeFonts,
          ...(Number.isFinite(limit) ? { limit } : {}),
          ...(Number.isFinite(offset) ? { offset } : {})
        }));
      }
      if (reqUrl.pathname === '/api/search') {
        const query = q('query');
        if (!query) return sendJson(400, { error: 'query is required' });
        const project = q('project');
        const scope = q('scope');
        const limit = q('limit') ? Number(q('limit')) : 50;
        return sendJson(200, await callJsonTool(client, 'search_specs', {
          ...(project ? { project } : {}),
          query,
          ...(scope ? { scope } : {}),
          limit
        }));
      }
      if (reqUrl.pathname === '/api/figma/comments') {
        try {
          return sendJson(200, await callJsonTool(client, 'list_figma_comments', { project: q('project') }));
        } catch (error) {
          if (/Unknown tool: list_figma_comments/.test(error.message)) return sendJson(200, { supported: false });
          throw error;
        }
      }
      if (reqUrl.pathname === '/api/srs') {
        const project = q('project');
        const query = q('query');
        const limit = q('limit') ? Number(q('limit')) : 500;
        const offset = q('offset') ? Number(q('offset')) : 0;
        try {
          return sendJson(200, await callJsonTool(client, 'list_srs', {
            ...(project ? { project } : {}),
            ...(query ? { query } : {}),
            ...(Number.isFinite(limit) ? { limit } : {}),
            ...(Number.isFinite(offset) ? { offset } : {})
          }));
        } catch (error) {
          if (/Unknown tool: list_srs/.test(error.message)) {
            return sendJson(200, { supported: false, hasSrs: false, sections: [] });
          }
          throw error;
        }
      }
      if (reqUrl.pathname === '/api/srs/section') {
        const section = q('section');
        if (!section) return sendJson(400, { error: 'section is required' });
        const project = q('project');
        const maxChars = q('max_chars') ? Number(q('max_chars')) : undefined;
        return sendJson(200, await callJsonTool(client, 'get_srs_section', {
          ...(project ? { project } : {}),
          section,
          ...(Number.isFinite(maxChars) ? { max_chars: maxChars } : {})
        }));
      }
      if (reqUrl.pathname === '/api/srs/search') {
        const query = q('query');
        if (!query) return sendJson(400, { error: 'query is required' });
        const project = q('project');
        const limit = q('limit') ? Number(q('limit')) : 50;
        return sendJson(200, await callJsonTool(client, 'search_srs', {
          ...(project ? { project } : {}),
          query,
          limit
        }));
      }
      if (reqUrl.pathname === '/api/srs/asset') {
        const asset = q('asset');
        if (!asset) return sendJson(400, { error: 'asset is required' });
        const project = q('project');
        const mode = q('mode') === 'preview' ? 'preview' : 'auto';
        const resAsset = await client.callTool('get_srs_asset', {
          ...(project ? { project } : {}),
          asset,
          mode
        });
        const img = resAsset?.content?.find(c => c.type === 'image');
        if (img?.data) {
          const bytes = Buffer.from(img.data, 'base64');
          res.writeHead(200, {
            'Content-Type': img.mimeType || 'image/png',
            'Content-Length': bytes.length,
            'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(bytes);
          return;
        }
        const svgContent = resAsset?.content?.[1]?.text;
        if (typeof svgContent === 'string') {
          const bytes = Buffer.from(svgContent, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Content-Length': bytes.length,
            'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(bytes);
          return;
        }
        return sendJson(404, { error: 'SRS asset unavailable' });
      }
      return sendJson(404, { error: 'Not found' });
    } catch (error) {
      return sendJson(400, { error: error.message });
    }
  });

  server.browseToken = browseToken;
  return server;
}

export function parseBrowseArgs(args) {
  const opts = {
    target: undefined,
    host: undefined,
    user: 'figma-reader',
    port: 22,
    key: undefined,
    local: false,
    dirs: [],
    srsDirs: [],
    configPath: null,
    projectFilters: [],
    httpPort: 0,
    dev: false,
    openBrowser: true
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const nextValue = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
      return args[++i];
    };
    if (arg === '--target') opts.target = nextValue();
    else if (arg === '--host') opts.host = nextValue();
    else if (arg === '--user') opts.user = nextValue();
    else if (arg === '--port') opts.port = Number(nextValue());
    else if (arg === '--key') opts.key = resolve(nextValue());
    else if (arg === '--local') opts.local = true;
    else if (arg === '--dir') opts.dirs.push(nextValue());
    else if (arg === '--srs-dir') opts.srsDirs.push(nextValue());
    else if (arg === '--config') opts.configPath = nextValue();
    else if (arg === '--project') opts.projectFilters.push(nextValue());
    else if (arg === '--http-port') {
      opts.httpPort = Number(nextValue());
      if (!Number.isInteger(opts.httpPort) || opts.httpPort < 0 || opts.httpPort > 65535) {
        throw new Error('--http-port must be between 0 and 65535');
      }
    } else if (arg === '--dev') opts.dev = true;
    else if (arg === '--no-open') opts.openBrowser = false;
    else throw new Error(`Unknown browse option: ${arg}`);
  }
  return opts;
}

function openBrowserUrl(url) {
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* ignore if desktop launcher is unavailable */ }
}

export async function runBrowse(args) {
  const opts = parseBrowseArgs(args);
  const explicitLocal = opts.local || opts.dirs.length > 0 || Boolean(opts.configPath) || opts.projectFilters.length > 0;
  let client;
  let modeLabel;
  let targetLabel;

  if (explicitLocal) {
    client = createInProcessMcpClient(opts);
    modeLabel = 'Local';
    targetLabel = opts.configPath || (opts.dirs.length ? `${opts.dirs.length} directory` : 'Registered projects');
  } else if (opts.host) {
    const target = validateConnectTarget({ host: opts.host, user: opts.user, port: opts.port });
    const sshArgs = [
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'IdentitiesOnly=yes',
      ...(opts.key ? ['-i', opts.key] : []),
      ...(target.port !== 22 ? ['-p', String(target.port)] : []),
      `${target.user}@${target.host}`
    ];
    client = createSshMcpClient({ sshArgs });
    modeLabel = 'SSH MCP';
    targetLabel = `${target.user}@${target.host}:${target.port}`;
  } else if (opts.target || hasSshAlias('figma-handoff-vps')) {
    const target = opts.target || 'figma-handoff-vps';
    if (target.startsWith('-') || !SAFE_SSH_TARGET_RE.test(target)) {
      throw new Error('Invalid --target SSH host alias.');
    }
    client = createSshMcpClient({ sshArgs: ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', target] });
    modeLabel = 'SSH MCP';
    targetLabel = target;
  } else {
    const localProjects = loadMcpProjects({});
    if (localProjects.length) {
      client = createInProcessMcpClient({});
      modeLabel = 'Local';
      targetLabel = `${localProjects.length} registered project(s)`;
    } else {
      throw new Error('No SSH alias "figma-handoff-vps" or local projects found. Run figma-handoff connect first, or pass --host / --dir.');
    }
  }

  // Verify connectivity before opening the browser so auth errors surface clearly in terminal.
  await callJsonTool(client, 'list_projects', {});

  const server = createBrowseServer({ client, modeLabel, targetLabel, dev: opts.dev });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(opts.httpPort, '127.0.0.1', done);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  console.log(`\n  Figma Handoff Explorer  ● Ready\n\n  Source   ${modeLabel} (${targetLabel})\n  URL      ${url}\n\n  Read-only browser opened locally. Press Ctrl+C to stop.\n`);
  if (opts.openBrowser) openBrowserUrl(url);

  await new Promise(resolveExit => {
    const shutdown = () => {
      client.close();
      server.close(() => resolveExit());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}
