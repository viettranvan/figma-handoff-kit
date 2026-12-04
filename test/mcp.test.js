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
        { name: 'fonts_guide.json', content: JSON.stringify({ fonts: [{ family: 'Inter', weights: [400, 600] }] }) }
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
    assert.equal(handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.equal(handleMessage({ jsonrpc: '2.0', id: 1, method: 'unknown' }).error.code, -32601);
    assert.equal(handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope' } }).error.code, -32602);
    const errCall = handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_frame', arguments: { path_or_id: '999:999' } } });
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
    assert.equal(lines[1].result.tools.length, 6);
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
