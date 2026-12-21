import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, realpathSync, lstatSync, readdirSync, rmSync, mkdtempSync } from 'node:fs';
import { resolve, relative, dirname, basename, isAbsolute, sep } from 'node:path';
import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { SNAPSHOT_GROUP_VERSION, computeSnapshotGroupHashes, diffSnapshotGroups } from './snapshot-groups.js';
const hash = data => createHash('sha256').update(data).digest('hex');
const sanitize = name => { const value = String(name).replace(/[\\/*?:"<>|]/g, '_').trim(); if (['', '.', '..'].includes(value)) return 'unnamed'; let prefix = ''; for (const char of value) { if (Buffer.byteLength(prefix + char) > 120) return prefix + '--' + hash(value).slice(0, 12); prefix += char; } return value; };
const load = (path, fallback) => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
const atomic = (path, value) => { writeFileSync(path + '.tmp', JSON.stringify(value, null, 2)); renameSync(path + '.tmp', path); };
const ALLOWED_ORIGINS = new Set(['null', 'https://www.figma.com', 'https://figma.com']);
const ALLOWED_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;

function tokensMatch(expected, actual) {
  if (typeof actual !== 'string' || !actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
function extractToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const header = req.headers['x-bridge-token'];
  return typeof header === 'string' ? header.trim() : '';
}

export function createBridge({ output, projectId, root, bridgeToken = randomBytes(24).toString('base64url') }) {
  output = resolve(output);
  mkdirSync(output, { recursive: true });
  output = realpathSync(output);
  function safe(base, path) {
    const dest = resolve(base, path);
    const rel = relative(base, dest);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('Invalid export path');
    let cursor = base;
    for (const part of rel.split(sep)) {
      cursor = resolve(cursor, part);
      if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) throw new Error('Symlink export paths are not allowed');
    }
    return dest;
  }
  function target(payload) {
    if (payload.project_id !== projectId) throw new Error('Project changed; reconnect plugin before exporting');
    if (!payload.document?.id || !Array.isArray(payload.node_path) || !payload.node_path.length) throw new Error('Document identity and node_path are required');
    const file = safe(output, 'export-manifest.json');
    const manifest = load(file, { version: 1, projectId, documents: {} });
    if (manifest.projectId !== projectId) throw new Error('Output belongs to another project');
    const id = String(payload.document.id);
    if (['__proto__', 'constructor', 'prototype'].includes(id)) throw new Error('Invalid document ID');
    const doc = manifest.documents[id] ??= { path: `${sanitize(payload.document.name || 'Figma')}--${hash(id).slice(0, 12)}`, nodes: {} };
    doc.name = payload.document.name;
    let parts = [doc.path];
    let parentId = null;
    for (const node of payload.node_path) {
      const nodeId = String(node.id);
      if (!node.id || ['__proto__', 'constructor', 'prototype'].includes(nodeId)) throw new Error('Invalid node ID');
      let entry = doc.nodes[nodeId];
      if (!entry) {
        parts.push(`${sanitize(node.name)}--${hash(nodeId).slice(0, 12)}`);
        entry = doc.nodes[nodeId] = { path: parts.join('/') };
      } else parts = entry.path.split('/');
      Object.assign(entry, { name: node.name, parentId });
      if (Number.isSafeInteger(node.order) && node.order >= 0) entry.order = node.order;
      if (typeof node.nodeType === 'string') entry.nodeType = node.nodeType;
      for (const field of ['absoluteBounds', 'relativeBounds']) {
        const bounds = node[field];
        if (bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) {
          const { x, y, width, height } = bounds;
          entry[field] = { x, y, width, height };
        }
      }
      parentId = nodeId;
    }
    const dest = safe(output, parts.join('/'));
    atomic(file, manifest);
    return dest;
  }
  function reconcileDocument(payload) {
    if (payload.project_id !== projectId) throw new Error('Wrong project');
    const { documentId, liveIds } = payload;
    if (typeof documentId !== 'string' || !Array.isArray(liveIds) || !liveIds.length ||
        liveIds.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid document inventory');
    const file = safe(output, 'export-manifest.json');
    const manifest = load(file, null);
    if (!manifest) return { removed: 0 };
    if (manifest.projectId !== projectId) throw new Error('Output belongs to another project');
    if (!Object.hasOwn(manifest.documents, documentId)) return { removed: 0 };
    const doc = manifest.documents[documentId];
    const live = new Set(liveIds);
    const stale = Object.entries(doc.nodes).filter(([id]) => !live.has(id));
    if (!stale.length) return { removed: 0 };

    const docDir = safe(output, doc.path);
    const protectedPaths = new Set();
    const protectedAncestors = new Set();
    for (const [id, entry] of Object.entries(doc.nodes)) {
      const path = safe(output, entry.path);
      if (!path.startsWith(docDir + sep)) throw new Error('Node path is outside its document');
      if (!live.has(id)) continue;
      protectedPaths.add(path);
      for (let parent = dirname(path); parent !== docDir; parent = dirname(parent)) protectedAncestors.add(parent);
    }
    const removals = new Set();
    function collect(path) {
      if (protectedPaths.has(path) || !existsSync(path)) return;
      if (!protectedAncestors.has(path)) {
        removals.add(path);
        return;
      }
      for (const child of readdirSync(path)) collect(safe(output, relative(output, resolve(path, child))));
    }
    for (const [, entry] of stale) collect(safe(output, entry.path));
    const paths = [...removals].sort((a,b) => a.length-b.length)
      .filter(path => {
        for (let parent = dirname(path); parent !== docDir; parent = dirname(parent)) {
          if (removals.has(parent)) return false;
        }
        return true;
      });

    const staging = mkdtempSync(resolve(output, '.prune-'));
    const moved = [];
    try {
      for (const [index, path] of paths.entries()) {
        const backup = resolve(staging, String(index));
        renameSync(path, backup);
        moved.push([path, backup]);
      }
      for (const [id] of stale) delete doc.nodes[id];
      safe(output, 'export-manifest.json.tmp');
      atomic(file, manifest);
    } catch (error) {
      for (const [path, backup] of moved.reverse()) renameSync(backup, path);
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    rmSync(staging, { recursive: true, force: true });
    console.log(`  Removed ${stale.length} deleted Figma nodes`);
    return { removed: stale.length };
  }

  function replaceSection(payload, commit) {
    if (payload.project_id !== projectId) throw new Error('Project changed; reconnect plugin before exporting');
    const file = safe(output, 'export-manifest.json');
    const manifest = load(file, null);
    if (!manifest) return { candidates: [] };
    if (manifest.projectId !== projectId) throw new Error('Output belongs to another project');
    const doc = Object.hasOwn(manifest.documents, payload.document?.id) && manifest.documents[payload.document.id];
    const section = payload.node_path?.at(-1);
    const parent = payload.node_path?.at(-2);
    if (!doc || !section?.id || !parent?.id) return { candidates: [] };
    const current = Object.hasOwn(doc.nodes, section.id) && doc.nodes[section.id];
    if (!commit && current && existsSync(safe(output, current.path))) return { candidates: [] };
    const candidates = Object.entries(doc.nodes)
      .filter(([id, entry]) => id !== section.id && entry.parentId === parent.id && entry.name === section.name &&
        dirname(entry.path) === doc.nodes[parent.id]?.path &&
        Object.values(doc.nodes).some(child => child.parentId === id || child.path.startsWith(entry.path + '/')) &&
        existsSync(safe(output, entry.path)))
      .map(([id, entry]) => ({ id, path: entry.path }));
    if (!commit) return { candidates };
    const previous = candidates.find(candidate => candidate.id === payload.previousId && candidate.path === payload.previousPath);
    if (!previous || !current || current.parentId !== parent.id || current.name !== section.name ||
        !Object.values(doc.nodes).some(child => child.path.startsWith(current.path + '/') &&
          existsSync(safe(output, child.path + '/.export-checkpoint.json')))) {
      throw new Error('Section changed or the new export is incomplete. The previous export was kept.');
    }
    const source = safe(output, previous.path);
    const archive = safe(dirname(output), '.' + basename(output) + '-section-archive');
    mkdirSync(archive, { recursive: true });
    const backup = safe(archive, randomUUID() + '-' + basename(source));
    renameSync(source, backup);
    try {
      for (const [id, entry] of Object.entries(doc.nodes)) {
        if (entry.path === previous.path || entry.path.startsWith(previous.path + '/')) delete doc.nodes[id];
      }
      atomic(file, manifest);
    } catch (error) {
      renameSync(backup, source);
      throw error;
    }
    return { backup };
  }
  function cacheMiss(payload, dest, checkpoint) {
    try {
      if (!payload.content_hash) return 'snapshot_missing';
      const state = load(safe(dest, checkpoint), null);
      if (!state) return 'checkpoint_missing';
      if (state.hash !== payload.content_hash) return 'snapshot_changed';
      if (!state.files?.length) return 'checkpoint_incomplete';
      for (const file of state.files) {
        const path = safe(dest, file.name);
        if (!existsSync(path)) return 'artifact_missing';
        if (hash(readFileSync(path)) !== file.hash) return 'artifact_mismatch';
      }
      return null;
    } catch { return 'cache_unreadable'; }
  }
  function guides(dest, files) {
    if (files.some(file => file.name === 'mobile_handoff.json' && JSON.parse(file.content).platform !== 'all')) return;
    const components = files.find(f => f.name === 'components_used.json');
    if (components) {
      const path = safe(output, 'DESIGN_SYSTEM_CATALOG.json');
      const catalog = load(path, {});
      for (const [name, data] of Object.entries(JSON.parse(components.content))) {
        if (['__proto__', 'constructor', 'prototype'].includes(name)) continue;
        const entry = catalog[name] ??= { componentSet: name, description: data.description || 'Shared Design System Component', totalUsageCount: 0, variantsEncountered: [], screensUsedIn: [], sampleSnippets: [], reuseRules: data.reuseRules || `Always reuse <${name}>. Do not create duplicate markup.` };
        entry.totalUsageCount += data.totalUsageCount ?? 1;
        const screen = relative(output, dest).split(sep).join('/');
        if (!entry.screensUsedIn.includes(screen)) entry.screensUsedIn.push(screen);
        for (const variant of data.variantsEncountered || []) {
          const prior = entry.variantsEncountered.find(v => JSON.stringify(v.properties) === JSON.stringify(variant.properties));
          if (prior) prior.count = (prior.count || 0) + (variant.count || 1); else entry.variantsEncountered.push(variant);
        }
        for (const sample of data.sampleUsages || []) if (sample.recommendedSnippet && !entry.sampleSnippets.includes(sample.recommendedSnippet)) entry.sampleSnippets.push(sample.recommendedSnippet);
      }
      atomic(path, catalog);
      const lines = ['# Project Design System & Component Reuse Guide', '', '> Consult this catalog and reuse existing components before implementing screens.', '', '| Component | Usage | Screens |', '| --- | --- | --- |'];
      const entries = Object.entries(catalog).sort((a,b) => b[1].totalUsageCount - a[1].totalUsageCount);
      for (const [name, item] of entries) lines.push(`| ${name} | ${item.totalUsageCount} | ${item.screensUsedIn.length} |`);
      for (const [name, item] of entries) lines.push('', `## ${name}`, item.description, '', item.reuseRules, '', '### Screens', ...item.screensUsedIn.map(p => `- ${p}`), '', '### Variants', '```json', JSON.stringify(item.variantsEncountered, null, 2), '```', '', '### Recommended snippets', '```jsx', ...item.sampleSnippets.slice(0,3), '```');
      writeFileSync(safe(output, 'DESIGN_SYSTEM_GUIDE.md'), lines.join('\n') + '\n');
    }
    const fonts = files.find(f => f.name === 'fonts_guide.json');
    if (fonts) {
      const f = JSON.parse(fonts.content);
      writeFileSync(safe(output, 'FONTS_SETUP.md'), ['# Project Fonts & Typography Setup', '', ...(f.fonts || []).map(font => `- ${font.family}: ${(font.weights || []).join(', ')}`), '', '## HTML', '```html', f.htmlLinkTag || '', '```', '', '## CSS', '```css', f.cssImportRule || '', `:root { --font-sans: ${f.cssFontFamilyStack || 'sans-serif'}; }`, 'body { font-family: var(--font-sans); }', '```', '', '## Tailwind', '```javascript', `module.exports = { theme: { extend: { fontFamily: { sans: [${f.cssFontFamilyStack || '"sans-serif"'}] } } } };`, '```'].join('\n'));
    }
  }
  let queue = Promise.resolve();
  let session = null;
  let job = null;
  const checkedGroups = new Map();
  const groupKey = (dest, canvas, contentHash) => `${dest}\0${canvas ? 'canvas' : 'screen'}\0${contentHash}`;
  function rememberGroups(dest, canvas, contentHash, groups) {
    if (!groups || !contentHash) return;
    const key = groupKey(dest, canvas, contentHash);
    checkedGroups.delete(key);
    checkedGroups.set(key, groups);
    if (checkedGroups.size > 2048) checkedGroups.delete(checkedGroups.keys().next().value);
  }
  function resolveGroups(dest, canvas, contentHash, snapshot) {
    if (typeof snapshot === 'string') return computeSnapshotGroupHashes(snapshot);
    return contentHash ? checkedGroups.get(groupKey(dest, canvas, contentHash)) ?? null : null;
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const send = (status, value) => { res.writeHead(status); res.end(JSON.stringify(value)); };
    const host = String(req.headers.host || '');
    if (!ALLOWED_HOST.test(host)) return send(403, { error: 'Forbidden host' });
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!ALLOWED_ORIGINS.has(origin)) return send(403, { error: 'Forbidden origin' });
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Bridge-Token');
    if (req.method === 'OPTIONS') return send(204, {});
    const authenticated = tokensMatch(bridgeToken, extractToken(req));
    if (req.method === 'GET' && ['/', '/health'].includes(req.url)) {
      if (!authenticated) {
        return send(200, { status: 'ok', runtime: 'node', protocol_version: 1, auth_required: true, authenticated: false });
      }
      return send(200, { status: 'ok', exports_dir: output, project_id: projectId, project_name: basename(root), project_root: root, runtime: 'node', protocol_version: 1, capabilities: ['target-export-v1', 'platform-export-v1', 'css-warmup-v1'], auth_required: true, authenticated: true });
    }
    if (!authenticated) return send(401, { error: 'Unauthorized: bridge token required' });
    if (req.method === 'GET' && req.url === '/sync/status') return send(200, { job, connected: !!session && Date.now() - session.seen < 10000, fileKey: session?.fileKey || null, documentId: session?.documentId || null, engineRevision: session?.engineRevision || null });
    if (req.method !== 'POST'  || !['/check', '/save', '/save-notes', '/document/reconcile', '/section/conflicts', '/section/replace', '/sync/pair', '/sync/poll', '/sync/start', '/sync/result', '/sync/unpair'].includes(req.url)) return send(404, { error: 'Not found' });
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) return send(415, { error: 'Content-Type must be application/json' });
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 128 * 1024 * 1024) throw new Error('Upload exceeds 128 MiB'); chunks.push(chunk); }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (req.url.startsWith('/sync/')) {
        if (payload.project_id !== projectId) throw new Error('Wrong project');
        if (req.url === '/sync/start') {
          if (req.headers.origin) throw new Error('Sync must be requested by the local CLI');
          if (!session || Date.now() - session.seen > 10000) throw new Error('Open the plugin, choose Save to project and enable CLI sync first.');
          if (job && ['queued','running'].includes(job.state)) throw new Error('A sync is already running');
          const platform = payload.platform ?? 'web';
          if (!['web', 'android', 'ios', 'mobile', 'all'].includes(platform)) throw new Error('Invalid export platform');
          if (platform !== 'web' && !session.platformExport) throw new Error('Reopen the updated plugin to use platform export.');
          if (payload.cssDuringScreenshot === true && !session.cssWarmup) throw new Error('Reopen the updated plugin to use CSS warmup.');
          if (payload.target) {
            if (session.fileKey && payload.target.fileKey !== session.fileKey) throw new Error('Requested Figma file is not paired. Reopen the updated plugin in that file and enable CLI sync/export.');
            if (!session.fileKey && !payload.allowPairedFile) throw new Error('Figma does not expose this file key. Verify the paired file, then use --paired-file explicitly.');
            if (!/^\d+:\d+$/.test(payload.target.nodeId) || ![1,2,3].includes(payload.scale || 2)) throw new Error('Invalid target node or scale');
            if (!session.targetExport) throw new Error('Plugin needs target-export-v1; reopen the updated local plugin.');
          }
          job = { id: randomUUID(), state:'queued', ...(payload.cssDuringScreenshot === true ? {cssDuringScreenshot:true} : {}), ...(platform !== 'web' ? {platform} : {}), documentId:session.documentId, createdAt:Date.now(), ...(payload.target ? {target:payload.target,scale:payload.scale || 2,force:!!payload.force,allowPairedFile:!session.fileKey && !!payload.allowPairedFile} : {}) };
          return send(200, job);
        }
        if (req.url === '/sync/pair') {
          if (!payload.documentId) throw new Error('Document ID required');
          const pairGraceMs = job && ['queued', 'running'].includes(job.state) ? 30000 : 10000;
          if (session && Date.now() - session.seen < pairGraceMs) {
            throw new Error(session.documentId === payload.documentId
              ? 'A previous CLI session for this document is still active.'
              : 'Another Figma document is paired; disable it first.');
          }
          if (job && ['queued','running'].includes(job.state)) { job.state='error'; job.error='Plugin session was replaced; retry export.'; }
          session = { documentId:payload.documentId, token:randomUUID(), seen:Date.now(), fileKey:payload.fileKey, engineRevision:payload.engineRevision, targetExport:payload.targetExport === true, platformExport:payload.platformExport === true, cssWarmup:payload.cssWarmup === true };
          return send(200, { token:session.token });
        }
        if (!session || session.token !== payload.token || session.documentId !== payload.documentId) throw new Error('Pairing expired; enable CLI sync again.');
        if (req.url === '/sync/unpair') {
          session = null;
          if (job && ['queued', 'running'].includes(job.state)) {
            job.state = 'error'; job.error = 'CLI sync was disabled in the plugin; an export already started may still finish.';
          }
          return send(200, { success: true });
        }
        session.seen = Date.now();
        if (req.url === '/sync/poll') {
          if (job?.state === 'queued') { job.state='running'; return send(200,{ job }); }
          return send(200,{ job:null });
        }
        if (req.url === '/sync/result') {
          if (!job || job.id !== payload.jobId) throw new Error('Unknown sync');
          job.state = payload.error ? 'error' : 'done'; job.error = payload.error; job.stats = payload.stats; job.profile = payload.profile;
          return send(200,{success:true});
        }
      }
      const task = queue.then(() => {
        if (req.url === '/document/reconcile') return reconcileDocument(payload);
        if (req.url === '/section/conflicts' || req.url === '/section/replace') return replaceSection(payload, req.url === '/section/replace');
        const dest = target(payload);
        if (req.url === '/check') {
          if (typeof payload.snapshot === 'string') payload.content_hash = hash(payload.snapshot);
          const checkpoint = payload.canvas ? '.canvas-checkpoint.json' : '.export-checkpoint.json';
          const groups = typeof payload.snapshot === 'string' ? computeSnapshotGroupHashes(payload.snapshot) : null;
          if (groups && payload.content_hash) rememberGroups(dest, !!payload.canvas, payload.content_hash, groups);
          const reason = cacheMiss(payload, dest, checkpoint);
          let changedGroups = null;
          if (reason === null && groups) {
            try {
              const statePath = safe(dest, checkpoint);
              const state = load(statePath, null);
              if (state && state.hash === payload.content_hash && (!state.groups || state.groupsVersion !== SNAPSHOT_GROUP_VERSION)) {
                atomic(statePath, { ...state, groupsVersion: SNAPSHOT_GROUP_VERSION, groups });
              }
            } catch {}
          } else if (reason === 'snapshot_changed' && groups) {
            try {
              const state = load(safe(dest, checkpoint), null);
              if (state?.groups && state.groupsVersion === SNAPSHOT_GROUP_VERSION) {
                changedGroups = diffSnapshotGroups(state.groups, groups);
              }
            } catch {}
          }
          if (reason) {
            const groupNote = changedGroups?.length ? ` [${changedGroups.join(', ')}]` : '';
            console.log(`  Cache miss [${payload.canvas ? 'canvas' : 'screen'}] ${reason}${groupNote} ${JSON.stringify(relative(output, dest))}`);
          }
          return {
            unchanged: reason === null,
            hash: payload.content_hash,
            reason,
            ...(changedGroups ? { changed_groups: changedGroups } : {})
          };
        }
        mkdirSync(dest, { recursive: true });
        if (req.url === '/save-notes') {
          const file = safe(dest, sanitize(payload.filename || 'flow_notes.md'));
          if (payload.filename === 'canvas_layers.json') {
            const layers = JSON.parse(payload.content);
            if (!Array.isArray(layers)) throw new Error('Invalid Canvas layers');
            safe(dest, 'canvas_layers.json.tmp');
            const state = safe(dest, '.canvas-checkpoint.json');
            safe(dest, '.canvas-checkpoint.json.tmp');
            if (existsSync(state)) unlinkSync(state);
            atomic(file, layers);
            if (payload.content_hash) {
              const groups = resolveGroups(dest, true, payload.content_hash, payload.snapshot);
              atomic(state, {
                hash: payload.content_hash,
                ...(groups ? { groupsVersion: SNAPSHOT_GROUP_VERSION, groups } : {}),
                files: [{ name: 'canvas_layers.json', hash: hash(readFileSync(file)) }]
              });
            }
          } else if (payload.filename === 'flow_notes.md' && payload.content === '') {
            if (existsSync(file)) unlinkSync(file);
          } else if (!existsSync(file) || readFileSync(file, 'utf8') !== (payload.content || '')) {
            writeFileSync(file, payload.content || '');
          }
          return { success: true, file };
        }
        if (!Array.isArray(payload.files) || !payload.files.length) throw new Error('No files provided');
        const state = safe(dest, '.export-checkpoint.json');
        if (existsSync(state)) unlinkSync(state);
        const records = [];
        for (const file of payload.files) {
          if (file.name.startsWith('/') || file.name.split('/').some(p => ['.', '..'].includes(p))) throw new Error('Invalid filename');
          const path = safe(dest, file.name.split('/').filter(Boolean).map(sanitize).join('/'));
          if (path === state || path === safe(dest, '.canvas-checkpoint.json')) throw new Error('Reserved checkpoint filename');
          mkdirSync(dirname(path), { recursive: true });
          const content = file.type === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
          writeFileSync(path, content);
          records.push({ name: relative(dest, path).split(sep).join('/'), hash: hash(content) });
        }
        guides(dest, payload.files);
        if (payload.content_hash) {
          const groups = resolveGroups(dest, false, payload.content_hash, payload.snapshot);
          atomic(state, {
            hash: payload.content_hash,
            ...(groups ? { groupsVersion: SNAPSHOT_GROUP_VERSION, groups } : {}),
            files: records
          });
        }
        console.log(`  Saved ${relative(output, dest)} (${records.length} files)`);
        return { success: true, saved_to: dest, files: records.map(f => f.name) };
      });
      queue = task.catch(() => {});
      send(200, await task);
    } catch (error) { send(400, { success: false, error: error.message }); }
  });
  server.bridgeToken = bridgeToken;
  return server;
}
