import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createBridge } from '../bin/bridge.js';
import { createMcpHandler } from '../bin/mcp.js';
import { createMcpStore, loadMcpProjects, readPngDimensions, safePath } from '../bin/mcp-store.js';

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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const offset = y * rowSize;
    raw[offset] = 0;
    for (let x = 0; x < width; x++) {
      raw[offset + 1 + x * 3] = (x * 7) % 256;
      raw[offset + 1 + x * 3 + 1] = (y * 11) % 256;
      raw[offset + 1 + x * 3 + 2] = 180;
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

async function seedFixtureExports(root) {
  const sapOut = join(root, 'sap-export');
  const scbOut = join(root, 'scb-export');
  const sapBridge = createBridge({ output: sapOut, projectId: 'sap-id', root });
  const scbBridge = createBridge({ output: scbOut, projectId: 'scb-id', root });
  await new Promise(resolve => sapBridge.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => scbBridge.listen(0, '127.0.0.1', resolve));

  const post = async (bridge, route, body) => {
    const res = await fetch(`http://127.0.0.1:${bridge.address().port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.bridgeToken}` },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  try {
    const pngB64 = makeSolidPng(64, 48).toString('base64');
    await post(sapBridge, '/save-notes', {
      project_id: 'sap-id',
      document: { id: 'doc-sap', name: 'SAP Portal' },
      node_path: [{ id: '1:1', name: 'Web App' }, { id: '10:1', name: 'Auth Section' }],
      filename: 'flow_notes.md',
      content: '# Auth Flow\n\n- Redirect back to dashboard after MFA.'
    });

    await post(sapBridge, '/save', {
      project_id: 'sap-id',
      document: { id: 'doc-sap', name: 'SAP Portal' },
      node_path: [{ id: '1:1', name: 'Web App' }, { id: '10:1', name: 'Auth Section' }, { id: '10:2', name: 'Sign In' }],
      content_hash: 'h1',
      files: [
        { name: 'screenshot.png', type: 'base64', content: pngB64 },
        { name: 'spec.md', content: '# Sign In\n\nPrimary CTA uses PrimaryButton with SSO fallback.' },
        { name: 'spec.json', content: JSON.stringify({ id: '10:2', width: 1440 }) },
        { name: 'design_tokens.json', content: JSON.stringify({ colors: { primary: '#0052cc' } }) },
        {
          name: 'components_used.json',
          content: JSON.stringify({
            PrimaryButton: {
              description: 'Primary call to action',
              totalUsageCount: 3,
              variantsEncountered: [{ properties: { size: 'lg' }, count: 3 }],
              sampleUsages: [{ recommendedSnippet: '<PrimaryButton size="lg">Sign in</PrimaryButton>' }]
            }
          })
        },
        { name: 'fonts_guide.json', content: JSON.stringify({ fonts: [{ family: 'Inter', weights: [400, 600] }] }) },
        {
          name: 'assets_manifest.json',
          content: JSON.stringify([
            {
              filename: 'assets/logo_10_3.svg',
              format: 'SVG',
              nodeId: '10:3',
              nodeName: 'Logo',
              dimensions: '24×24px',
              purpose: 'Icon / Vector graphic'
            },
            {
              filename: 'assets/hero_10_4.png',
              format: 'PNG',
              nodeId: '10:4',
              nodeName: 'Hero',
              dimensions: '64×48px',
              purpose: 'Original image bytes'
            },
            {
              filename: 'assets/hero_alt_10_4.png',
              format: 'PNG',
              nodeId: '10:4',
              nodeName: 'Hero',
              dimensions: '64×48px',
              purpose: 'Original image bytes'
            }
          ])
        },
        { name: 'assets/logo_10_3.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>' },
        { name: 'assets/hero_10_4.png', type: 'base64', content: pngB64 },
        { name: 'assets/hero_alt_10_4.png', type: 'base64', content: pngB64 }
      ]
    });

    await post(sapBridge, '/save', {
      project_id: 'sap-id',
      document: { id: 'doc-sap:ios', name: 'SAP Portal (ios)' },
      node_path: [{ id: '1:1', name: 'Mobile App' }, { id: '10:2', name: 'Sign In Mobile' }],
      content_hash: 'h2',
      files: [
        { name: 'screenshot.png', type: 'base64', content: pngB64 },
        { name: 'spec.md', content: '# Sign In Mobile\n\niOS biometric sign-in.' },
        { name: 'mobile_handoff.json', content: JSON.stringify({ version: 1, platform: 'ios' }) }
      ]
    });

    await post(scbBridge, '/save', {
      project_id: 'scb-id',
      document: { id: 'doc-scb', name: 'Course Builder' },
      node_path: [{ id: '2:1', name: 'Design' }, { id: '20:2', name: 'Analytics' }],
      content_hash: 'h3',
      files: [
        { name: 'spec.md', content: '# Analytics\n\nChart threshold legend.' }
      ]
    });
  } finally {
    await new Promise(resolve => sapBridge.close(resolve));
    await new Promise(resolve => scbBridge.close(resolve));
  }

  return { sapOut, scbOut };
}

test('MCP store handles projects, tree, flow notes, design system, search, and path security', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fhk-mcp-store-'));
  try {
    const { sapOut, scbOut } = await seedFixtureExports(root);
    const configPath = join(root, 'mcp.json');
    writeFileSync(configPath, JSON.stringify({
      projects: [
        { name: 'sap', dir: './sap-export' },
        { name: 'scb', dir: './scb-export' }
      ]
    }));

    const projects = loadMcpProjects({ configPath });
    assert.equal(projects.length, 2);
    assert.deepEqual(projects.map(p => p.name), ['sap', 'scb']);

    const store = createMcpStore({ projects, cacheDir: join(root, 'cache') });

    // 1. list_projects
    const listed = store.listProjects();
    assert.equal(listed.length, 2);
    assert.equal(listed[0].hasDesignSystemCatalog, true);
    assert.equal(listed[0].hasFontsSetup, true);

    // 2. list_tree with dash-normalized nodeId and document filter
    const tree = store.listTree({ project: 'sap', nodeId: '10-1' });
    assert.equal(tree.totalMatched, 2);
    assert.ok(tree.nodes.some(n => n.nodeId === '10:1' && n.hasFlowNotes));
    assert.ok(tree.nodes.some(n => n.nodeId === '10:2' && n.hasSpec && n.hasScreenshot));

    // 3. get_flow_notes on child frame includes ancestor section notes
    const notes = store.getFlowNotes({ project: 'sap', path_or_id: '10:2', document: 'web' });
    assert.equal(notes.hasFlowNotes, false);
    assert.equal(notes.ancestorNotes.length, 1);
    assert.match(notes.ancestorNotes[0].content, /Redirect back to dashboard after MFA/);

    // 4. Ambiguous nodeId across web and ios requires disambiguation
    assert.throws(() => store.getFrame({ project: 'sap', path_or_id: '10:2' }), /Multiple matches/);

    // 5. get_frame default skips image bytes and reads PNG dimensions from header
    const frame = store.getFrame({ project: 'sap', path_or_id: '10:2', document: 'web', include_json: true });
    assert.equal(frame.image, null);
    assert.deepEqual(frame.metadata.screenshot.dimensions, { width: 64, height: 48 });
    assert.match(frame.specMd, /PrimaryButton/);
    assert.equal(frame.jsonData['spec.json'].width, 1440);

    // 6. get_design_system summary + component detail + include_fonts opt-in
    const dsSummary = store.getDesignSystem({ project: 'sap' });
    assert.equal(dsSummary.totalComponents, 1);
    assert.equal(dsSummary.components[0].name, 'PrimaryButton');
    assert.equal(dsSummary.fontsSetup, undefined);
    const dsWithFonts = store.getDesignSystem({ project: 'sap', include_fonts: true });
    assert.match(dsWithFonts.fontsSetup, /Inter/);

    const dsDetail = store.getDesignSystem({ project: 'sap', component: 'primarybutton' });
    assert.equal(dsDetail.matchedCount, 1);
    assert.equal(dsDetail.components[0].variantsEncountered[0].properties.size, 'lg');

    // 7. search_specs across notes and specs
    const noteHits = store.searchSpecs({ project: 'sap', query: 'MFA', scope: 'notes' });
    assert.equal(noteHits.returned, 1);
    assert.equal(noteHits.matches[0].file, 'flow_notes.md');
    const specHits = store.searchSpecs({ project: 'scb', query: 'threshold', scope: 'specs' });
    assert.equal(specHits.returned, 1);
    assert.equal(specHits.matches[0].name, 'Analytics');

    // 8. get_flow_notes falls back to path ancestors even when parentId is null in manifest
    const manifestPath = join(sapOut, 'export-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.documents['doc-sap'].nodes['10:2'].parentId = null;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const notesNoParentId = store.getFlowNotes({ project: 'sap', path_or_id: '10:2', document: 'web' });
    assert.equal(notesNoParentId.ancestorNotes.length, 1);
    assert.match(notesNoParentId.ancestorNotes[0].content, /Redirect back to dashboard after MFA/);

    // 9. safePath blocks traversal and symlinks inside export root
    assert.throws(() => safePath(sapOut, '../scb-export/export-manifest.json'), /Invalid export path/);
    assert.throws(() => safePath(sapOut, '/etc/passwd'), /Invalid export path|Symlink/);
    const linkPath = join(sapOut, 'leak-link');
    symlinkSync(scbOut, linkPath);
    assert.throws(() => safePath(sapOut, 'leak-link/export-manifest.json'), /Symlink export paths are not allowed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP image handling caches previews outside read-only export dirs and guards oversized originals', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fhk-mcp-img-'));
  const exportDir = join(root, 'export');
  const cacheDir = join(root, 'cache');
  const frameRel = 'Doc--1/Page--2/Screen--3';
  const frameDir = join(exportDir, frameRel);
  mkdirSync(frameDir, { recursive: true });
  writeFileSync(join(exportDir, 'export-manifest.json'), JSON.stringify({
    version: 1,
    projectId: 'p1',
    documents: {
      d1: {
        path: 'Doc--1',
        name: 'Doc',
        nodes: {
          '1:1': { path: 'Doc--1/Page--2', name: 'Page', parentId: null },
          '1:2': { path: frameRel, name: 'Screen', parentId: '1:1' }
        }
      }
    }
  }));
  const png = makeSolidPng(80, 60);
  assert.deepEqual(readPngDimensions(png), { width: 80, height: 60 });
  writeFileSync(join(frameDir, 'screenshot.png'), png);
  writeFileSync(join(frameDir, 'spec.md'), '# Screen\n\nContent.');

  let convertCalls = 0;
  const fakeJpeg = Buffer.from('ffd8ffe000104a4649460001ffd9', 'hex');
  const store = createMcpStore({
    projects: loadMcpProjects({ dirs: [`demo=${exportDir}`] }),
    cacheDir,
    maxImageBytes: png.length - 10, // force original to exceed maxImageBytes
    convertImage: ({ destPath }) => {
      convertCalls++;
      writeFileSync(destPath, fakeJpeg);
      return 'mock-converter';
    }
  });

  // Lock export directory as read-only to mirror read-only ACL on server.
  chmodSync(frameDir, 0o555);
  chmodSync(exportDir, 0o555);
  try {
    const preview1 = store.getFrame({ path_or_id: '1:2', include_screenshot: 'preview' });
    assert.equal(preview1.image.mimeType, 'image/jpeg');
    assert.equal(preview1.image.source, 'mock-converter');
    assert.equal(convertCalls, 1);

    // Second call uses cacheDir without invoking converter again.
    const preview2 = store.getFrame({ path_or_id: '1:2', include_screenshot: true });
    assert.equal(preview2.image.source, 'cache');
    assert.equal(convertCalls, 1);

    // Oversized original safely falls back to preview with a warning instead of returning huge base64.
    const originalOverLimit = store.getFrame({ path_or_id: '1:2', include_screenshot: 'original' });
    assert.equal(originalOverLimit.image.mimeType, 'image/jpeg');
    assert.match(originalOverLimit.imageWarning, /exceeds/);

    // Without a converter and over limit, returns no image + clear warning.
    const noConvStore = createMcpStore({
      projects: [{ id: 'p1', name: 'demo', dir: exportDir }],
      cacheDir: join(root, 'empty-cache'),
      maxImageBytes: png.length - 10,
      convertImage: () => null
    });
    const blocked = noConvStore.getFrame({ path_or_id: '1:2', include_screenshot: 'original' });
    assert.equal(blocked.image, null);
    assert.match(blocked.imageWarning, /no image resize tool/);
  } finally {
    chmodSync(exportDir, 0o755);
    chmodSync(frameDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP JSON-RPC handler and CLI stdio process work end-to-end without polluting stdout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fhk-mcp-e2e-'));
  try {
    const { sapOut } = await seedFixtureExports(root);
    const cacheDir = join(root, 'cache');

    // Protocol unit checks on handler directly
    const store = createMcpStore({ projects: loadMcpProjects({ dirs: [`sap=${sapOut}`] }), cacheDir });
    const { handleMessage } = createMcpHandler(store, { version: '0.2.6' });
    assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.equal((await handleMessage({ jsonrpc: '2.0', id: 1, method: 'unknown' })).error.code, -32601);
    assert.equal((await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
    const errCall = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_frame', arguments: { path_or_id: '999:999' } } });
    assert.equal(errCall.result.isError, true);

    // Help verification
    const helpA = spawnSync(process.execPath, [cli, 'mcp', '--help'], { encoding: 'utf8', timeout: 3000 });
    const helpB = spawnSync(process.execPath, [cli, 'help', 'mcp'], { encoding: 'utf8', timeout: 3000 });
    assert.equal(helpA.status, 0);
    assert.equal(helpA.stdout, helpB.stdout);
    assert.match(helpA.stdout, /figma-handoff mcp/);

    // Real stdio child process spawn
    const child = spawn(process.execPath, [cli, 'mcp', '--dir', `sap=${sapOut}`, '--cache-dir', cacheDir], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });

    const lines = [];
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) lines.push(JSON.parse(line));
      }
    });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_projects', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_frame', arguments: { path_or_id: '10:2', document: 'web', include_screenshot: 'preview' } }
      }
    ];
    for (const msg of requests) child.stdin.write(JSON.stringify(msg) + '\n');
    child.stdin.end();

    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MCP process timed out')), 10000);
      child.once('close', exitCode => { clearTimeout(timer); resolve(exitCode); });
    });
    assert.equal(code, 0, stderr);
    assert.equal(stderr, '');
    assert.equal(lines.length, 4);
    assert.equal(lines[0].result.protocolVersion, '2025-03-26');
    assert.equal(lines[1].result.tools.length, 13);
    assert.ok(lines[1].result.tools.some(t => t.name === 'list_figma_comments'));
    assert.ok(lines[1].result.tools.some(t => t.name === 'get_asset'));
    assert.ok(lines[1].result.tools.some(t => t.name === 'list_srs'));
    assert.equal(JSON.parse(lines[2].result.content[0].text)[0].name, 'sap');

    const frameContent = lines[3].result.content;
    assert.equal(frameContent[0].type, 'text');
    assert.match(frameContent[0].text, /PrimaryButton/);
    assert.equal(frameContent[1].type, 'image');
    assert.ok(Buffer.from(frameContent[1].data, 'base64').length > 0);
    assert.equal(existsSync(cacheDir), true);

    // Oversized line on stdin returns JSON-RPC error without crashing or parsing tail
    const { PassThrough } = await import('node:stream');
    const { serveMcpStream } = await import('../bin/mcp.js');
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const outChunks = [];
    outStream.on('data', c => outChunks.push(c.toString('utf8')));
    const serving = serveMcpStream({ input: inStream, output: outStream, store, version: '0.2.6', maxLineBytes: 128 });
    inStream.write('x'.repeat(200) + '\n');
    inStream.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }) + '\n');
    inStream.end();
    await serving;
    const streamMsgs = outChunks.join('').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(streamMsgs.length, 2);
    assert.equal(streamMsgs[0].error.code, -32600);
    assert.equal(streamMsgs[1].id, 9);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Canvas scope includes positioned sections and standalone layers without flow notes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fhk-canvas-'));
  const output = join(root, 'export');
  const bridge = createBridge({ output, projectId: 'sap-id', root });
  await new Promise(resolve => bridge.listen(0, '127.0.0.1', resolve));
  try {
    const absoluteBounds = { x: -240, y: 180, width: 900, height: 500 };
    const relativeBounds = { ...absoluteBounds, x: 60, y: 40 };
    const page = { id: '1:1', name: 'Design', nodeType: 'PAGE' };
    const section = { id: '1:2', name: 'Sign in & SSO', nodeType: 'SECTION', absoluteBounds, relativeBounds };
    const layers = [
      { id: '1:3', nodeType: 'CONNECTOR', order: 0, bounds: { x: 10, y: 220, width: 80, height: 3 },
        connector: { start: { endpointNodeId: '1:5' }, end: { endpointNodeId: '1:6' } }, svg: '<svg/>' },
      { id: '1:4', nodeType: 'TEXT', name: 'User action', order: 1, bounds: { x: 10, y: 180, width: 80, height: 20 }, svg: '<svg/>' }
    ];
    const response = await fetch(`http://127.0.0.1:${bridge.address().port}/save-notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.bridgeToken}` },
      body: JSON.stringify({ project_id: 'sap-id', document: { id: 'doc', name: 'SAP' }, node_path: [page, section],
        filename: 'canvas_layers.json', content: JSON.stringify(layers) })
    });
    assert.equal(response.status, 200);
    const store = createMcpStore({ projects: loadMcpProjects({ dirs: [`sap=${output}`] }), cacheDir: join(root, 'cache') });
    const items = store.listCanvasBounds({ project: 'sap' }).items;
    assert.equal(items.length, 2);
    const result = items.find(item => item.nodeType === 'SECTION');
    assert.equal(result.parentId, page.id);
    assert.deepEqual(result.absoluteBounds, absoluteBounds);
    assert.deepEqual(result.relativeBounds, relativeBounds);
    assert.deepEqual(result.layers, layers);
    assert.deepEqual(store.listCanvasBounds({ project: 'sap', document: 'doc', scope: result.path }).items, [result]);
  } finally {
    bridge.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP get_asset lists manifest, returns SVG text and raster images, and enforces path security', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fhk-mcp-asset-'));
  try {
    const { sapOut, scbOut } = await seedFixtureExports(root);
    const cacheDir = join(root, 'cache');
    const png = makeSolidPng(80, 60);
    const fakeJpeg = Buffer.from('ffd8ffe000104a4649460001ffd9', 'hex');

    const store = createMcpStore({
      projects: loadMcpProjects({ dirs: [`sap=${sapOut}`, `scb=${scbOut}`] }),
      cacheDir
    });

    // 1. Omit asset -> lists assets_manifest.json entries without loading spec.json
    const listed = store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web' });
    assert.equal(listed.kind, 'list');
    assert.equal(listed.hasManifest, true);
    assert.equal(listed.count, 3);
    assert.equal(listed.assets[0].filename, 'assets/logo_10_3.svg');

    // 2. Read SVG by full filename, basename, and nodeId
    const svgByFull = store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: 'assets/logo_10_3.svg' });
    assert.equal(svgByFull.kind, 'svg');
    assert.equal(svgByFull.metadata.mimeType, 'image/svg+xml');
    assert.equal(svgByFull.metadata.manifestEntry.nodeId, '10:3');
    assert.match(svgByFull.content, /<svg /);

    const svgByBase = store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: 'logo_10_3.svg' });
    assert.equal(svgByBase.content, svgByFull.content);

    const svgByNode = store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: '10:3' });
    assert.equal(svgByNode.metadata.filename, 'assets/logo_10_3.svg');

    // 3. Ambiguous nodeId across multiple image fills requires filename
    assert.throws(
      () => store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: '10:4' }),
      /Multiple assets match nodeId/
    );

    // 4. Raster PNG returns image payload and optional raw base64 only when requested
    const pngDefault = store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: 'assets/hero_10_4.png' });
    assert.equal(pngDefault.kind, 'image');
    assert.equal(pngDefault.image.mimeType, 'image/png');
    assert.equal(pngDefault.image.mode, 'original');
    assert.equal(pngDefault.metadata.base64, undefined);

    const pngWithB64 = store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: 'assets/hero_10_4.png', include_base64: true });
    assert.ok(typeof pngWithB64.metadata.base64 === 'string' && pngWithB64.metadata.base64.length > 0);

    // 5. Oversized raster asset falls back to preview JPEG and omits original base64
    const bigFrameRel = 'Course Builder--fde18467d395/Design--70a37d8f972f/Analytics--7e652e449d20';
    const bigAssetsDir = join(scbOut, bigFrameRel, 'assets');
    mkdirSync(bigAssetsDir, { recursive: true });
    writeFileSync(join(bigAssetsDir, 'big_20_9.png'), png);
    writeFileSync(join(scbOut, bigFrameRel, 'assets_manifest.json'), JSON.stringify([
      { filename: 'assets/big_20_9.png', format: 'PNG', nodeId: '20:9', nodeName: 'Big' }
    ]));

    const smallCapStore = createMcpStore({
      projects: [{ id: 'scb-id', name: 'scb', dir: scbOut }],
      cacheDir: join(root, 'cache-cap'),
      maxImageBytes: png.length - 10,
      convertImage: ({ destPath }) => {
        writeFileSync(destPath, fakeJpeg);
        return 'mock-converter';
      }
    });
    const oversized = smallCapStore.getAsset({ project: 'scb', path_or_id: '20:2', asset: '20:9', include_base64: true });
    assert.equal(oversized.kind, 'image');
    assert.equal(oversized.image.mimeType, 'image/jpeg');
    assert.equal(oversized.image.mode, 'preview');
    assert.match(oversized.metadata.warning, /exceeds/);
    assert.equal(oversized.metadata.base64, undefined);
    assert.match(oversized.metadata.base64Omitted, /original file/);

    // 6. Security: blocks traversal, non-assets files, and symlinks inside assets/
    assert.throws(() => store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: '../spec.json' }), /Invalid export path/);
    assert.throws(() => store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: 'spec.json' }), /Asset not found/);
    const signInAssets = join(sapOut, 'SAP Portal--8f8587daf3f6/Web App--d6b5915c4605/Auth Section--5e01603443fb/Sign In--665ca27fc427/assets');
    symlinkSync(join(scbOut, 'export-manifest.json'), join(signInAssets, 'escape.svg'));
    assert.throws(
      () => store.getAsset({ project: 'sap', path_or_id: '10:2', document: 'web', asset: 'assets/escape.svg' }),
      /Symlink export paths are not allowed/
    );

    // 7. JSON-RPC handler formats list, SVG (metadata + raw SVG text), and PNG (metadata + image block)
    const { handleMessage } = createMcpHandler(store, { version: '0.2.8' });
    const rpcSvg = await handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'get_asset', arguments: { project: 'sap', path_or_id: '10:2', document: 'web', asset: '10:3' } }
    });
    assert.equal(rpcSvg.result.isError, undefined);
    assert.equal(rpcSvg.result.content.length, 2);
    assert.equal(JSON.parse(rpcSvg.result.content[0].text).filename, 'assets/logo_10_3.svg');
    assert.match(rpcSvg.result.content[1].text, /^<svg /);

    const rpcPng = await handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'get_asset', arguments: { project: 'sap', path_or_id: '10:2', document: 'web', asset: 'assets/hero_10_4.png' } }
    });
    assert.equal(rpcPng.result.content.length, 2);
    assert.equal(rpcPng.result.content[1].type, 'image');
    assert.equal(rpcPng.result.content[1].mimeType, 'image/png');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP srsDir supports list_srs, get_srs_section, get_srs_asset, and search_srs safely', () => {
  const root = mkdtempSync(join(tmpdir(), 'fhk-mcp-srs-'));
  try {
    const sapOut = join(root, 'sap-export');
    const sapSrs = join(root, 'sap-srs');
    mkdirSync(sapOut, { recursive: true });
    mkdirSync(join(sapSrs, 'sections'), { recursive: true });
    mkdirSync(join(sapSrs, 'assets'), { recursive: true });
    writeFileSync(join(sapOut, 'export-manifest.json'), JSON.stringify({ version: 1, projectId: 'sap-id', documents: {} }));
    writeFileSync(join(sapSrs, 'INDEX.md'), '# SAP SRS\n\n- [01-auth](sections/01-auth.md)\n');
    writeFileSync(join(sapSrs, 'COMMENTS.md'), '# Comments\n\n### Comment #0 — BA\nUse MFA redirect.\n');
    writeFileSync(join(sapSrs, 'sections/01-auth.md'), '> **Parent section:** Overview\n\n## 1. Auth Flow\n\nRequire ADFS SSO.\n\n![Flow](../assets/flow.png)\n');
    writeFileSync(join(sapSrs, 'assets/flow.png'), makeSolidPng(32, 32));
    writeFileSync(join(sapSrs, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      project: 'sap',
      title: 'SAP SRS',
      version: '1.2',
      updatedAt: '2026-12-07',
      sourceType: 'single-docx',
      commentsCount: 1,
      sections: [
        {
          index: 1,
          id: '01-auth',
          title: '1. Auth Flow',
          ancestors: ['Overview'],
          file: 'sections/01-auth.md',
          headings: ['## 1. Auth Flow'],
          wordCount: 8,
          summary: 'Require ADFS SSO.'
        }
      ]
    }));

    const configPath = join(root, 'mcp.json');
    writeFileSync(configPath, JSON.stringify({
      projects: [{ name: 'sap', dir: './sap-export', srsDir: './sap-srs' }]
    }));

    const projects = loadMcpProjects({ configPath });
    const store = createMcpStore({ projects, cacheDir: join(root, 'cache') });

    const listedProjects = store.listProjects();
    assert.equal(listedProjects[0].hasSrs, true);
    assert.equal(listedProjects[0].srs.version, '1.2');
    assert.equal(listedProjects[0].srs.sectionCount, 1);

    const srsList = store.listSrs({ project: 'sap' });
    assert.equal(srsList.hasSrs, true);
    assert.equal(srsList.hasComments, true);
    assert.equal(srsList.sections[0].id, '01-auth');

    const secByNum = store.getSrsSection({ project: 'sap', section: '1' });
    assert.match(secByNum.content, /Require ADFS SSO/);
    assert.deepEqual(secByNum.assets, ['flow.png']);

    const secComments = store.getSrsSection({ project: 'sap', section: 'COMMENTS.md' });
    assert.match(secComments.content, /Use MFA redirect/);

    const asset = store.getSrsAsset({ project: 'sap', asset: '../assets/flow.png' });
    assert.equal(asset.kind, 'image');
    assert.equal(asset.image.mimeType, 'image/png');

    assert.throws(() => store.getSrsAsset({ project: 'sap', asset: '../manifest.json' }), /Invalid SRS asset|not found/);

    const search = store.searchSrs({ project: 'sap', query: 'ADFS' });
    assert.equal(search.matches.length, 1);
    assert.equal(search.matches[0].id, '01-auth');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('explicit phases isolate Figma paths and SRS with shared pages and no fallback', t => {
  const root = mkdtempSync(join(tmpdir(), 'scb-phases-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, 'mcp.json');
  const nodes = {};
  for (const n of [1, 2, 3]) {
    const path = 'doc/page' + n;
    nodes[n + ':1'] = { path, nodeType: 'PAGE' };
    nodes[n + ':2'] = { path: path + '/frame', parentId: n + ':1', nodeType: 'FRAME' };
    mkdirSync(join(root, path, 'frame'), { recursive: true });
    writeFileSync(join(root, path, 'frame/spec.md'), 'frame ' + n);
    mkdirSync(join(root, 'srs' + n, 'sections'), { recursive: true });
    writeFileSync(join(root, 'srs' + n, 'sections/doc.md'), '# Requirement ' + n);
  }
  writeFileSync(join(root, 'export-manifest.json'), JSON.stringify({ documents: { doc: { nodes } } }));
  const config = { dir: '.', figmaFileKey: 'Example', srsDir: 'srs1', sharedPageIds: ['3:1'], phases: {
    one: { pageIds: ['1:1'], srsDir: 'srs1' }, two: { pageIds: ['2-1'], srsDir: 'srs2' },
    pending: { pageIds: ['2:1'] }
  } };
  for (const projects of [[{ name: 'scb', ...config }], { scb: config }]) {
    writeFileSync(configPath, JSON.stringify({ projects }));
    const store = createMcpStore({ projects: loadMcpProjects({ configPath }) });
    const url = 'https://www.figma.com/design/Example/SCB?node-id=1-2';
    assert.equal(store.listTree({ nodeId: url }).phase, 'one');
    assert.equal(store.getFrame({ path_or_id: '1:2' }).metadata.phase, 'one');
    assert.equal(store.getFlowNotes({ path_or_id: url }).phase, 'one');
    assert.equal(store.listCanvasBounds({ nodeId: '1-2' }).phase, 'one');
    assert.equal(store.searchSpecs({ nodeId: '1:2', query: 'frame' }).phase, 'one');
    assert.equal(store.getSrsSection({ nodeId: url, section: '1' }).phase, 'one');
    assert.equal(store.listSrs({ nodeId: '1-1', phase: 'pending' }).hasSrs, false);
    assert.equal(store.getFrame({ path_or_id: '3:2' }).metadata.phase, undefined);
    for (const nodeId of ['2:2', '3:2', '4:2']) {
      assert.throws(() => store.listSrs({ nodeId }), /unique phase/);
    }
    assert.throws(() => store.listSrs({ nodeId: url.replace('Example', 'Other') }), /file key/);
    assert.equal(store.listSrs({ nodeId: '3:2', phase: 'two' }).phase, 'two');
    assert.equal(store.listProjects()[0].phases.pending.hasSrs, false);
    assert.equal(store.listTree().totalMatched, 6);
    assert.deepEqual(store.listTree({ phase: 'two' }).nodes.map(n => n.nodeId).sort(), ['2:1','2:2','3:1','3:2']);
    assert.throws(() => store.getFrame({ phase: 'two', path_or_id: 'doc/page1/frame' }), /not found/);
    assert.throws(() => store.listTree({ phase: 'bad' }), /Unknown phase/);
    assert.equal(store.listSrs({ phase: 'pending' }).hasSrs, false);
    assert.match(store.getSrsSection({ section: '1', phase: 'two' }).content, /Requirement 2/);
    assert.match(store.getSrsSection({ section: '1' }).content, /Requirement 1/);
  }
});
