import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../bin/bridge.js';
test('Node bridge preserves identity, checks hashes, writes binary/notes/catalog and rejects mismatched projects', async () => {
 const output = mkdtempSync(join(tmpdir(), 'figma-node-'));
 const server = createBridge({ output, projectId: 'test', root: output });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const url = `http://127.0.0.1:${server.address().port}`;
 const payload = { project_id: 'test', document: { id: 'file', name: 'Copy' }, node_path: [{ id: '1:2', name: 'Screen' }], content_hash: 'before' };
 const post = async (path, data = payload) => { const response = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.bridgeToken}` }, body: JSON.stringify(data) }); return { status: response.status, ...await response.json() }; };
 try {
  const publicHealth = await (await fetch(url + '/health')).json();
  assert.equal(publicHealth.runtime, 'node');
  assert.equal(publicHealth.auth_required, true);
  assert.equal(publicHealth.authenticated, false);
  assert.equal(publicHealth.project_id, undefined);
  assert.equal(publicHealth.project_root, undefined);
  assert.equal(publicHealth.exports_dir, undefined);
  const authHealth = await (await fetch(url + '/health', { headers: { Authorization: `Bearer ${server.bridgeToken}` } })).json();
  assert.equal(authHealth.authenticated, true);
  assert.equal(authHealth.project_id, 'test');
  const hashed = await post('/check', { ...payload, snapshot: '123456789' });
  assert.equal(hashed.hash, '15e2b0d3c33891ebb0f1ef609ec419420c20e320ce94c65fbc8c3312448eb225');
  assert.equal((await post('/check')).unchanged, false);
  payload.files = [{ name: 'assets/icon.png', type: 'base64', content: Buffer.from('png').toString('base64') }, { name: 'components_used.json', content: JSON.stringify({ Button: { totalUsageCount: 1 } }) }, { name: 'fonts_guide.json', content: JSON.stringify({ fonts: [{ family: 'Inter', weights: [400] }] }) }];
  const saved = await post('/save'); assert.equal(saved.status, 200);
  assert.equal((await post('/check')).unchanged, true);
  payload.document.name = 'Renamed'; payload.node_path[0].name = 'Changed';
  assert.equal((await post('/check')).unchanged, true);
  assert.equal((await post('/save')).saved_to, saved.saved_to);
  payload.content_hash = 'after'; assert.equal((await post('/check')).reason, 'snapshot_changed');
  payload.content_hash = 'before'; unlinkSync(join(saved.saved_to, 'assets/icon.png'));
  assert.equal((await post('/check')).reason, 'artifact_missing');
  assert.equal((await post('/save-notes', { ...payload, filename: 'flow_notes.md', content: 'Notes' })).status, 200);
  assert.equal(readFileSync(join(saved.saved_to, 'flow_notes.md'), 'utf8'), 'Notes');
  const canvas = { ...payload, canvas: true, snapshot: 'section decor' };
  const canvasCheck = await post('/check', canvas);
  assert.equal(canvasCheck.unchanged, false);
  assert.equal((await post('/save-notes', { ...canvas, filename: 'canvas_layers.json', content: '[]', content_hash: canvasCheck.hash })).status, 200);
  assert.equal((await post('/check', canvas)).unchanged, true);
  assert.equal((await post('/check', { ...canvas, snapshot: 'changed decor' })).unchanged, false);
  unlinkSync(join(saved.saved_to, 'canvas_layers.json'));
  assert.equal((await post('/check', canvas)).unchanged, false);
  assert.ok(JSON.parse(readFileSync(join(output, 'DESIGN_SYSTEM_CATALOG.json'))).Button);
  assert.match(readFileSync(join(output, 'FONTS_SETUP.md'), 'utf8'), /Inter/);
  assert.equal((await post('/check', { ...payload, project_id: 'wrong' })).status, 400);
  assert.equal((await post('/save', { ...payload, files: [{ name: '../escape', content: 'bad' }] })).status, 400);
 } finally { await new Promise(resolve => server.close(resolve)); rmSync(output, { recursive: true }); }
});

test('same Figma document can export independently to A and B; copied manifests are rejected', async () => {
 const { copyFileSync } = await import('node:fs');
 const dir = mkdtempSync(join(tmpdir(), 'figma-two-destinations-'));
 const a = join(dir, 'A'), b = join(dir, 'B');
 const servers = [createBridge({ output:a, projectId:'A', root:dir }), createBridge({ output:b, projectId:'B', root:dir })];
 try {
  for (const server of servers) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const payload = { document:{id:'same-figma-file',name:'Design'},node_path:[{id:'1:2',name:'Screen'}],snapshot:'same-design' };
  const post = async (index, project, route='/check') => {
   const r = await fetch(`http://127.0.0.1:${servers[index].address().port}${route}`,{method:'POST',headers:{'Content-Type':'application/json', Authorization: `Bearer ${servers[index].bridgeToken}`},body:JSON.stringify({...payload,project_id:project,files:[{name:'spec.json',content:'{}'}]})});
   return { status:r.status,...await r.json() };
  };
  assert.equal((await post(0,'A','/save')).status,200);
  const original = readFileSync(join(a,'export-manifest.json'),'utf8');
  assert.equal((await post(1,'A')).status,400);
  assert.equal((await post(1,'B','/save')).status,200);
  assert.equal(JSON.parse(readFileSync(join(b,'export-manifest.json'))).projectId,'B');
  copyFileSync(join(a,'export-manifest.json'),join(b,'export-manifest.json'));
  const conflict = await post(1,'B');
  assert.match(conflict.error,/Output belongs to another project/);
  assert.equal(readFileSync(join(a,'export-manifest.json'),'utf8'),original);
 } finally {
  for (const server of servers) await new Promise(resolve=>server.close(resolve));
  rmSync(dir,{recursive:true,force:true});
 }
});

test('section replacement is scoped to sibling exports and archives only after a new save', async () => {
 const output = mkdtempSync(join(tmpdir(), 'figma-replace-'));
 const server = createBridge({ output, projectId: 'test', root: output });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const document = {id:'copy:android', name:'Copy'};
 const section = id => [{id:'page', name:'Design'}, {id, name:'Analytics'}];
 const send = async (route, payload) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
   method:'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.bridgeToken}` }, body:JSON.stringify({project_id:'test',document,...payload})
  });
  return {status:response.status,...await response.json()};
 };
 const save = id => send('/save',{node_path:[...section(id),{id:id+'-screen',name:'Screen'}],
  content_hash:'snapshot', files:[{name:'spec.json',content:id}]});
 try {
  const old = await save('old');
  assert.equal(old.status,200);
  assert.deepEqual((await send('/section/conflicts',{node_path:section('old')})).candidates,[]);
  assert.deepEqual((await send('/section/conflicts',{node_path:section('new'),document:{id:'copy:ios'}})).candidates,[]);
  const found = await send('/section/conflicts',{node_path:section('new')});
  assert.equal(found.candidates.length,1);
  const payload = {node_path:section('new'),previousId:'old',previousPath:found.candidates[0].path};
  assert.equal((await send('/section/replace',payload)).status,400);
  assert.equal(readFileSync(join(old.saved_to,'spec.json'),'utf8'),'old');
  const current = await save('new');
  assert.equal(readFileSync(join(old.saved_to,'spec.json'),'utf8'),'old');
  const replaced = await send('/section/replace',payload);
  assert.equal(replaced.status,200,replaced.error);
  assert.throws(()=>readFileSync(join(old.saved_to,'spec.json')), {code:'ENOENT'});
  assert.equal(readFileSync(join(current.saved_to,'spec.json'),'utf8'),'new');
  const nodes = JSON.parse(readFileSync(join(output,'export-manifest.json'),'utf8')).documents[document.id].nodes;
  assert.equal(nodes.old,undefined);
  assert.equal(nodes['old-screen'],undefined);
  assert.ok(nodes.new);
  rmSync(replaced.backup,{recursive:true});
 } finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(output,{recursive:true});
 }
});

test('bridge blocks unauthenticated requests, evil origins, non-JSON posts, and non-localhost hosts', async () => {
 const output = mkdtempSync(join(tmpdir(), 'figma-sec-'));
 const server = createBridge({ output, projectId: 'secret-id', root: output });
 await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
 const port = server.address().port;
 const url = `http://127.0.0.1:${port}`;
 try {
  // Evil cross-origin GET/OPTIONS/POST rejected with 403 and no ACAO header
  const evilHealth = await fetch(url + '/health', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evilHealth.status, 403);
  assert.equal(evilHealth.headers.get('access-control-allow-origin'), null);

  const evilPost = await fetch(url + '/save-notes', {
   method: 'POST',
   headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
   body: JSON.stringify({ project_id: 'secret-id' })
  });
  assert.equal(evilPost.status, 403);

  // Sandboxed iframe Origin: null without token is rejected with 401 on POST and /sync/status
  const noTokenPost = await fetch(url + '/save-notes', {
   method: 'POST',
   headers: { Origin: 'null', 'Content-Type': 'application/json' },
   body: JSON.stringify({ project_id: 'secret-id' })
  });
  assert.equal(noTokenPost.status, 401);
  assert.equal(noTokenPost.headers.get('access-control-allow-origin'), 'null');
  assert.equal((await fetch(url + '/sync/status')).status, 401);

  // Valid token with text/plain (CORS simple request) is rejected with 415
  const textPlain = await fetch(url + '/check', {
   method: 'POST',
   headers: { Origin: 'null', 'Content-Type': 'text/plain', Authorization: `Bearer ${server.bridgeToken}` },
   body: JSON.stringify({ project_id: 'secret-id' })
  });
  assert.equal(textPlain.status, 415);

  // Non-localhost Host header (DNS rebinding) rejected with 403 via raw HTTP
  const http = await import('node:http');
  const hostStatus = await new Promise((resolve, reject) => {
   const req = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', headers: { Host: 'evil.example:3055' } }, res => {
    res.resume();
    resolve(res.statusCode);
   });
   req.on('error', reject);
   req.end();
  });
  assert.equal(hostStatus, 403);

  // Valid Origin: null + Bearer token + application/json works
  const ok = await fetch(url + '/save-notes', {
   method: 'POST',
   headers: { Origin: 'null', 'Content-Type': 'application/json', Authorization: `Bearer ${server.bridgeToken}` },
   body: JSON.stringify({ project_id: 'secret-id', document: { id: 'd', name: 'Doc' }, node_path: [{ id: '1:1', name: 'Frame' }], content: 'Safe note' })
  });
  assert.equal(ok.status, 200);
 } finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(output, { recursive: true, force: true });
 }
});

test('full-document reconciliation removes deleted exports and preserves moved frames under old paths', async () => {
  const output = mkdtempSync(join(tmpdir(), 'figma-prune-'));
  const server = createBridge({ output, projectId: 'test', root: output });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const payload = { project_id: 'test', document: { id: 'doc', name: 'Design' } };
  async function post(route, data) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.bridgeToken}` },
      body: JSON.stringify({ ...payload, ...data })
    });
    return { status: response.status, ...await response.json() };
  }
  const page = { id: 'page', name: 'Page' };
  const section = { id: 'section', name: 'Old section' };
  const moved = { id: 'moved', name: 'Moved' };
  const deleted = { id: 'deleted', name: 'Deleted' };
  const excluded = { id: 'excluded', name: 'Excluded' };
  try {
    const files = [{ name: 'spec.json', content: '{}' }];
    const kept = await post('/save', { node_path: [page, section, moved], files });
    const gone = await post('/save', { node_path: [page, section, deleted], files });
    const omitted = await post('/save', { node_path: [excluded], files });
    const notes = await post('/save-notes', { node_path: [page, section], content: 'Old notes' });
    assert.equal((await post('/check', { node_path: [page, moved] })).status, 200);
    assert.equal((await post('/document/reconcile', { documentId: 'doc', liveIds: [] })).status, 400);
    const inventory = { documentId: 'doc', liveIds: ['page', 'moved', 'excluded'] };
    assert.equal((await post('/document/reconcile', inventory)).removed, 2);
    assert.equal((await post('/document/reconcile', inventory)).removed, 0);
    assert.equal(readFileSync(join(kept.saved_to, 'spec.json'), 'utf8'), '{}');
    assert.equal(readFileSync(join(omitted.saved_to, 'spec.json'), 'utf8'), '{}');
    assert.throws(() => readFileSync(join(gone.saved_to, 'spec.json')), { code: 'ENOENT' });
    assert.throws(() => readFileSync(notes.file), { code: 'ENOENT' });
    const nodes = JSON.parse(readFileSync(join(output, 'export-manifest.json'))).documents.doc.nodes;
    assert.deepEqual(Object.keys(nodes).sort(), ['excluded', 'moved', 'page']);
    assert.equal(nodes.moved.parentId, 'page');
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(output, { recursive: true, force: true });
  }
});

test('bridge persists per-group snapshot hashes, reports changed_groups, and backfills legacy checkpoints on cache hit', async () => {
  const { writeFileSync } = await import('node:fs');
  const { SNAPSHOT_GROUP_VERSION } = await import('../bin/snapshot-groups.js');
  const output = mkdtempSync(join(tmpdir(), 'figma-groups-'));
  const server = createBridge({ output, projectId: 'test', root: output });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, data) => {
    const response = await fetch(url + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.bridgeToken}` },
      body: JSON.stringify({ project_id: 'test', document: { id: 'doc', name: 'Design' }, node_path: [{ id: '1:2', name: 'Screen' }], ...data })
    });
    return { status: response.status, ...await response.json() };
  };
  const makeSnapshot = (componentValue = 'Default', text = 'Hello') => JSON.stringify({
    version: 5,
    scale: 2,
    snapshot: {
      schemaVersion: 0,
      components: { '10:1': { key: 'k1', name: 'Btn' } },
      componentSets: {},
      styles: {},
      document: {
        id: '1:2',
        name: 'Screen',
        type: 'INSTANCE',
        componentId: '10:1',
        componentProperties: { State: { type: 'VARIANT', value: componentValue } },
        children: [{ id: '1:3', name: 'Label', type: 'TEXT', characters: text }]
      }
    }
  });
  try {
    const snap1 = makeSnapshot('Default', 'Hello');
    const check1 = await post('/check', { snapshot: snap1 });
    assert.equal(check1.unchanged, false);
    assert.equal(check1.reason, 'checkpoint_missing');
    assert.equal(check1.changed_groups, undefined);

    const saved = await post('/save', { content_hash: check1.hash, files: [{ name: 'spec.json', content: '{}' }] });
    assert.equal(saved.status, 200);
    const cpPath = join(saved.saved_to, '.export-checkpoint.json');
    const cp1 = JSON.parse(readFileSync(cpPath, 'utf8'));
    assert.equal(cp1.hash, check1.hash);
    assert.equal(cp1.groupsVersion, SNAPSHOT_GROUP_VERSION);
    assert.ok(cp1.groups.component);
    assert.ok(cp1.groups.content);

    // Unchanged check returns cache hit
    assert.equal((await post('/check', { snapshot: snap1 })).unchanged, true);

    // Component property change reports only ['component']
    const snap2 = makeSnapshot('Hover', 'Hello');
    const check2 = await post('/check', { snapshot: snap2 });
    assert.equal(check2.unchanged, false);
    assert.equal(check2.reason, 'snapshot_changed');
    assert.deepEqual(check2.changed_groups, ['component']);

    // Component + text change reports ['component', 'content']
    const snap3 = makeSnapshot('Hover', 'Updated');
    const check3 = await post('/check', { snapshot: snap3 });
    assert.deepEqual(check3.changed_groups, ['component', 'content']);

    // Legacy checkpoint without groups: unchanged check succeeds AND backfills groups
    writeFileSync(cpPath, JSON.stringify({ hash: cp1.hash, files: cp1.files }, null, 2));
    const legacyMiss = await post('/check', { snapshot: snap2 });
    assert.equal(legacyMiss.reason, 'snapshot_changed');
    assert.equal(legacyMiss.changed_groups, undefined);

    const legacyHit = await post('/check', { snapshot: snap1 });
    assert.equal(legacyHit.unchanged, true);
    const backfilled = JSON.parse(readFileSync(cpPath, 'utf8'));
    assert.equal(backfilled.groupsVersion, SNAPSHOT_GROUP_VERSION);
    assert.deepEqual(backfilled.groups, cp1.groups);

    // Canvas checkpoint also stores groups and reports changed_groups
    const makeCanvas = x => JSON.stringify({
      version: 1,
      snapshots: [{ id: '2:1', name: 'Note', nodeType: 'TEXT', order: 0, bounds: { x, y: 0, width: 10, height: 10 }, snapshot: { schemaVersion: 0, components: {}, componentSets: {}, styles: {}, document: { id: '2:1', name: 'Note', type: 'TEXT', characters: 'hi' } } }]
    });
    const c1 = await post('/check', { canvas: true, snapshot: makeCanvas(10) });
    await post('/save-notes', { canvas: true, filename: 'canvas_layers.json', content: '[]', content_hash: c1.hash });
    const canvasCp = JSON.parse(readFileSync(join(saved.saved_to, '.canvas-checkpoint.json'), 'utf8'));
    assert.equal(canvasCp.groupsVersion, SNAPSHOT_GROUP_VERSION);
    assert.ok(canvasCp.groups.layout);
    const c2 = await post('/check', { canvas: true, snapshot: makeCanvas(25) });
    assert.equal(c2.reason, 'snapshot_changed');
    assert.deepEqual(c2.changed_groups, ['layout']);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(output, { recursive: true, force: true });
  }
});
