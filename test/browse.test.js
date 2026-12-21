import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { deflateSync } from 'node:zlib';
import {
  createBrowseServer,
  createInProcessMcpClient,
  createSshMcpClient,
  hasSshAlias,
  parseFrameMarkdown
} from '../bin/browse.js';
import { serveMcpStream } from '../bin/mcp.js';
import { createMcpStore, loadMcpProjects } from '../bin/mcp-store.js';

const cli = fileURLToPath(new URL('../bin/figma-export.js', import.meta.url));

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function seedFixture(dir) {
  const exportDir = join(dir, 'web-export');
  const docDir = join(exportDir, 'App--1');
  const sectionDir = join(docDir, 'Auth--2');
  const screenDir = join(sectionDir, 'Login--3');
  mkdirSync(screenDir, { recursive: true });
  writeFileSync(join(exportDir, 'export-manifest.json'), JSON.stringify({
    version: 1,
    projectId: 'p1',
    documents: {
      d1: {
        path: 'App--1',
        name: 'App',
        nodes: {
          '1:1': { path: 'App--1/Auth--2', name: 'Auth', parentId: null },
          '1:2': { path: 'App--1/Auth--2/Login--3', name: 'Login', parentId: '1:1' }
        }
      }
    }
  }));
  writeFileSync(join(sectionDir, 'flow_notes.md'), '# Auth Notes\n\nRequire SSO.');
  writeFileSync(join(screenDir, 'spec.md'), '# Login\n\nUse `<script>alert(1)</script>` safely.');
  writeFileSync(join(screenDir, 'spec.json'), JSON.stringify({ id: '1:2', width: 1440, height: 960 }));
  writeFileSync(join(screenDir, 'screenshot.png'), makeSolidPng(32, 24));
  writeFileSync(join(exportDir, 'DESIGN_SYSTEM_CATALOG.json'), JSON.stringify({
    Btn: {
      componentSet: 'Btn',
      description: 'Action button',
      totalUsageCount: 2,
      variantsEncountered: [{ properties: { size: 'md' }, count: 2 }],
      screensUsedIn: ['App--1/Auth--2/Login--3'],
      sampleSnippets: ['<Btn />']
    }
  }));
  const srsDir = join(dir, 'web-srs');
  mkdirSync(join(srsDir, 'sections'), { recursive: true });
  mkdirSync(join(srsDir, 'assets'), { recursive: true });
  writeFileSync(join(srsDir, 'INDEX.md'), '# Web SRS\n');
  writeFileSync(join(srsDir, 'sections/01-login.md'), '## Login\n\nRequire SSO.\n\n![Flow](../assets/flow.png)\n');
  writeFileSync(join(srsDir, 'assets/flow.png'), makeSolidPng(20, 20));
  writeFileSync(join(srsDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    project: 'web',
    title: 'Web SRS',
    version: '1.0',
    updatedAt: '2026-12-07',
    commentsCount: 0,
    sections: [{ index: 1, id: '01-login', title: 'Login', ancestors: [], file: 'sections/01-login.md', headings: ['## Login'], wordCount: 4, summary: 'Require SSO.' }]
  }));
  return { exportDir, srsDir };
}

test('parseFrameMarkdown extracts metadata, spec markdown, and JSON specs', () => {
  const sample = [
    '# Login',
    '- Project: web',
    '- Document: App (web)',
    '- Node ID: 1:2',
    '- Path: App--1/Auth--2/Login--3',
    '- Files: spec.md, spec.json, screenshot.png',
    '',
    '# Login',
    '',
    'Body paragraph.',
    '',
    '## JSON Specs',
    '```json',
    JSON.stringify({ 'spec.json': { width: 1440 } }, null, 2),
    '```'
  ].join('\n');

  const parsed = parseFrameMarkdown(sample);
  assert.equal(parsed.metadata.name, 'Login');
  assert.equal(parsed.metadata.nodeId, '1:2');
  assert.deepEqual(parsed.metadata.availableFiles, ['spec.md', 'spec.json', 'screenshot.png']);
  assert.equal(parsed.specMd, '# Login\n\nBody paragraph.');
  assert.equal(parsed.jsonData['spec.json'].width, 1440);
});

test('browse server exposes authenticated read-only endpoints and blocks unauthorized/cross-origin requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fhk-browse-'));
  const { exportDir, srsDir } = seedFixture(dir);
  const client = createInProcessMcpClient({ dirs: [`web=${exportDir}`], srsDirs: [`web=${srsDir}`] });
  const server = createBrowseServer({ client, modeLabel: 'Local', targetLabel: 'web' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'X-Browse-Token': server.browseToken };

  try {
    // HTML page serves explorer UI
    const htmlRes = await fetch(base + '/');
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Figma Handoff Explorer/);
    assert.match(html, /id="toggle-sidebar"/);
    assert.match(html, /id="btn-srs-nav"/);
    assert.match(html, /id="rail-tooltip"/);
    assert.match(html, /srs-prose-cell/);
    assert.ok(html.includes(server.browseToken));

    // Security gates: missing token -> 401, bad origin -> 403, POST -> 405, bad Host -> 403
    assert.equal((await fetch(base + '/api/projects')).status, 401);
    assert.equal((await fetch(base + '/api/projects', { headers: { ...headers, Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(base + '/api/projects', { method: 'POST', headers })).status, 405);

    const http = await import('node:http');
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example' } }, r => {
        r.resume();
        resolve(r.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 403);

    // API endpoints work cleanly with X-Browse-Token
    const projects = await fetch(base + '/api/projects', { headers }).then(r => r.json());
    assert.equal(projects.projects[0].name, 'web');

    const tree = await fetch(base + '/api/tree?project=web', { headers }).then(r => r.json());
    assert.equal(tree.totalMatched, 2);

    const batch = await fetch(base + '/api/canvas/bounds?project=web', { headers }).then(r => r.json());
    assert.equal(batch.supported, true);
    assert.equal(batch.items.length, 1);
    assert.equal(batch.items[0].bounds.width, 1440);
    const empty = await fetch(base + '/api/canvas/bounds?project=web&scope=missing', { headers }).then(r => r.json());
    assert.deepEqual(empty.items, []);

    const boundsRes = await fetch(base + '/api/frame/bounds?project=web&path_or_id=1:2', { headers });
    assert.equal(boundsRes.status, 200);
    const bounds = await boundsRes.json();
    assert.equal(bounds.nodeId, '1:2');
    assert.equal(bounds.bounds.width, 1440);

    const frame = await fetch(base + '/api/frame?project=web&path_or_id=1:2', { headers }).then(r => r.json());
    assert.equal(frame.metadata.nodeId, '1:2');
    assert.match(frame.specMd, /<script>alert\(1\)<\/script>/);
    assert.equal(frame.jsonData['spec.json'].width, 1440);
    assert.match(frame.flowNotes.ancestorNotes[0].content, /Require SSO/);

    const imgRes = await fetch(base + '/api/frame/image?project=web&path_or_id=1:2&mode=original', { headers });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.ok((await imgRes.arrayBuffer()).byteLength > 0);

    const ds = await fetch(base + '/api/design-system?project=web&component=Btn', { headers }).then(r => r.json());
    assert.equal(ds.components[0].name, 'Btn');

    const search = await fetch(base + '/api/search?project=web&query=SSO', { headers }).then(r => r.json());
    assert.equal(search.matches.length, 1);

    const srs = await fetch(base + '/api/srs?project=web', { headers }).then(r => r.json());
    assert.equal(srs.hasSrs, true);
    assert.equal(srs.sections[0].id, '01-login');

    const srsSec = await fetch(base + '/api/srs/section?project=web&section=01-login', { headers }).then(r => r.json());
    assert.match(srsSec.content, /Require SSO/);

    const srsAsset = await fetch(base + '/api/srs/asset?project=web&asset=flow.png', { headers });
    assert.equal(srsAsset.status, 200);
    assert.equal(srsAsset.headers.get('content-type'), 'image/png');

    const srsSearch = await fetch(base + '/api/srs/search?project=web&query=SSO', { headers }).then(r => r.json());
    assert.equal(srsSearch.matches.length, 1);
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Browse and MCP return open and resolved Figma threads with replies', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fhk-comments-'));
  const { exportDir, srsDir } = seedFixture(dir);
  const configPath = join(dir, 'mcp.json');
  writeFileSync(join(dir, 'figma.token'), 'test-figma-token', { mode: 0o600 });
  writeFileSync(configPath, JSON.stringify({
    figmaTokenFile: 'figma.token',
    projects: {
      web: { dir: exportDir, figmaFileKey: 'File123' },
      docs: { dir: srsDir }
    }
  }));
  const fetchHttp = globalThis.fetch;
  const resolvedAt = '2026-12-20T00:00:00Z';
  const figmaComments = t.mock.fn(async (_url, options) => {
    assert.equal(options.headers['X-Figma-Token'], 'test-figma-token');
    assert.equal(options.redirect, 'error');
    await new Promise(resolve => setImmediate(resolve));
    return Response.json({ comments: [
      { id: '3', parent_id: '2', message: 'Customer confirmed SSO.' },
      { id: '1', message: 'Open design question.' },
      { id: '2', message: 'Internal decision.', resolved_at: resolvedAt, user: { handle: 'Designer', email: 'private@example.com' } }
    ] });
  });
  t.mock.method(globalThis, 'fetch', (url, options) =>
    url === 'https://api.figma.com/v1/files/File123/comments' ? figmaComments(url, options) : fetchHttp(url, options));

  const client = createInProcessMcpClient({ configPath });
  const server = createBrowseServer({ client });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { 'X-Browse-Token': server.browseToken };
    const route = base + '/api/figma/comments';
    assert.equal((await fetch(route + '?project=web')).status, 401);
    assert.equal((await fetch(route + '?project=unknown', { headers })).status, 400);
    const disabled = await fetch(route + '?project=docs', { headers }).then(res => res.json());
    assert.equal(disabled.configured, false);
    assert.equal(figmaComments.mock.callCount(), 0);

    const response = await fetch(route + '?project=web', { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const browse = await response.json();
    assert.deepEqual(browse.threads.map(thread => thread.resolvedAt), [null, resolvedAt]);
    assert.equal(browse.threads[1].replies[0].message, 'Customer confirmed SSO.');
    assert.doesNotMatch(JSON.stringify(browse), /private@example.com|test-figma-token/);

    const input = new PassThrough();
    const output = new PassThrough();
    let stdout = '';
    output.on('data', chunk => { stdout += chunk; });
    const store = createMcpStore({ projects: loadMcpProjects({ configPath, projectFilters: ['web'] }) });
    const serving = serveMcpStream({ input, output, store });
    input.end(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_figma_comments', arguments: { project: 'web' } }
    }) + '\n');
    await serving;
    assert.deepEqual(JSON.parse(JSON.parse(stdout).result.content[0].text), browse);
    assert.equal(figmaComments.mock.callCount(), 2);
  } finally {
    client.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browse stdio MCP client communicates with spawned MCP process and detects SSH aliases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fhk-browse-stdio-'));
  const { exportDir } = seedFixture(dir);
  const sshCfg = join(dir, 'ssh_config');
  writeFileSync(sshCfg, 'Host figma-handoff-vps\n  HostName example.com\n');
  assert.equal(hasSshAlias('figma-handoff-vps', sshCfg), true);
  assert.equal(hasSshAlias('missing-alias', sshCfg), false);

  const client = createSshMcpClient({
    command: process.execPath,
    sshArgs: [cli, 'mcp', '--dir', `web=${exportDir}`]
  });
  try {
    const res = await client.callTool('list_projects', {});
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed[0].name, 'web');
    assert.equal(parsed[0].totalNodes, 2);
  } finally {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }

  for (const args of [['browse', '--help'], ['help', 'browse']]) {
    const res = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 3000 });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /figma-handoff browse/);
  }
});

test('browse-ui.html script parses cleanly and computes Canvas comment pin and region geometry', () => {
  const htmlPath = fileURLToPath(new URL('../bin/browse-ui.html', import.meta.url));
  const html = readFileSync(htmlPath, 'utf8');
  const scriptMatch = /<script>([\s\S]*)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'browse-ui.html should contain inline script');
  const scriptSource = scriptMatch[1].replace('__BROWSE_CONFIG_JSON__', '{"token":"test"}');
  // Throws SyntaxError if any JS syntax issue was introduced
  assert.doesNotThrow(() => new Script(scriptSource));

  assert.match(html, /aria-label="Canvas comments"/);
  assert.match(html, /data-comments-toggle/);
  assert.match(html, /data-comment-filter="open"/);
  assert.match(html, /data-comment-filter="resolved"/);
  assert.match(html, /data-comment-filter="all"/);
  assert.match(html, /canvas-comment-pin/);
  assert.match(html, /canvas-comment-region/);
  assert.match(html, /canvas-comments-sidebar/);
  assert.match(html, /canvas-comments-list/);
  assert.match(html, /Search canvas comments/);
  assert.match(html, /Show on Canvas/);

  // Extract and execute the pure helper functions directly
  const helperBlock = /function normalizeNodeId[\s\S]*?function computeCommentRegionBox[\s\S]*?\n    \}/.exec(scriptSource);
  assert.ok(helperBlock, 'comment pin geometry helpers should exist');
  const helpers = new Function(`${helperBlock[0]}; return { normalizeNodeId, figmaNodeUrl, computeCommentRegionBox };`)();

  assert.equal(helpers.normalizeNodeId('123-456'), '123:456');
  assert.equal(helpers.normalizeNodeId('123:456'), '123:456');
  assert.equal(helpers.figmaNodeUrl('FileKey', '11372:186292'), 'https://www.figma.com/design/FileKey?node-id=11372-186292');
  assert.equal(helpers.figmaNodeUrl('FileKey', ''), 'https://www.figma.com/design/FileKey');

  assert.equal(helpers.computeCommentRegionBox(100, 200, { node_id: '1:2' }), null);
  assert.deepEqual(
    helpers.computeCommentRegionBox(1196, 808.625, { region_width: 396, region_height: 667, comment_pin_corner: 'bottom-right' }),
    { left: 800, top: 141.625, width: 396, height: 667 }
  );
  assert.deepEqual(
    helpers.computeCommentRegionBox(100, 200, { region_width: 40, region_height: 60, comment_pin_corner: 'bottom-left' }),
    { left: 100, top: 140, width: 40, height: 60 }
  );
  assert.deepEqual(
    helpers.computeCommentRegionBox(100, 200, { region_width: 40, region_height: 60, comment_pin_corner: 'top-right' }),
    { left: 60, top: 200, width: 40, height: 60 }
  );
  assert.deepEqual(
    helpers.computeCommentRegionBox(100, 200, { region_width: 40, region_height: 60, comment_pin_corner: 'top-left' }),
    { left: 100, top: 200, width: 40, height: 60 }
  );
});
