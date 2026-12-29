import { parseExportUrl } from './export-url.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readProjects } from './projects.js';

const DEFAULT_MAX_IMAGE_BYTES = 3_500_000;
const DEFAULT_PREVIEW_MAX_DIM = 1600;
const DEFAULT_PREVIEW_QUALITY = 82;
const DEFAULT_MAX_SPEC_CHARS = 45_000;
const DEFAULT_MAX_SRS_CHARS = 60_000;
const DEFAULT_DESIGN_SYSTEM_LIMIT = 100;
const DEFAULT_TREE_LIMIT = 200;
const DEFAULT_SRS_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 25;
const ASSET_MIME_TYPES = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

const hash = data => createHash('sha256').update(data).digest('hex');

export function safePath(base, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('Invalid export path');
  if (isAbsolute(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    throw new Error('Invalid export path');
  }
  const normalized = relPath.replace(/\\/g, '/');
  const dest = resolve(base, normalized);
  const rel = relative(base, dest);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    throw new Error('Invalid export path');
  }
  let cursor = base;
  for (const part of rel.split(sep)) {
    cursor = resolve(cursor, part);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw new Error('Symlink export paths are not allowed');
    }
  }
  return dest;
}

export function normalizeNodeId(value) {
  const raw = String(value || '').trim();
  return /^\d+-\d+$/.test(raw) ? raw.replace('-', ':') : raw;
}

export function readPngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  const sig = '89504e470d0a1a0a';
  if (buffer.subarray(0, 8).toString('hex') !== sig) return null;
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

function readJsonSafe(filePath, fallback = null) {
  if (!existsSync(filePath)) return fallback;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function deriveDirLabel(dirPath) {
  const base = basename(dirPath);
  if (['export', 'exports', 'figma'].includes(base.toLowerCase())) {
    const parent = basename(dirname(dirPath));
    if (parent && parent !== '/' && parent !== '.') return parent;
  }
  return base || 'project';
}

function parseDirSpec(spec) {
  const eq = spec.indexOf('=');
  if (eq > 0 && !spec.slice(0, eq).includes('/') && !spec.slice(0, eq).includes('\\')) {
    return { name: spec.slice(0, eq).trim(), dir: spec.slice(eq + 1).trim() };
  }
  return { name: null, dir: spec.trim() };
}

function resolveSrsDir(srsDir) {
  if (!srsDir) return null;
  const resolved = resolve(srsDir);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`SRS directory does not exist: ${resolved}`);
  }
  return realpathSync(resolved);
}

function buildProjectEntry({ name, dir, id, phases, sharedPageIds, srsDir = null, figmaFileKey, figmaTokenFile }) {
  if (figmaFileKey !== undefined && (typeof figmaFileKey !== 'string' || !/^[a-zA-Z0-9]+$/.test(figmaFileKey))) {
    throw new Error('figmaFileKey must be a Figma file or branch key');
  }
  const resolved = resolve(dir);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`Export directory does not exist: ${resolved}`);
  }
  const realDir = realpathSync(resolved);
  const manifestPath = join(realDir, 'export-manifest.json');
  const manifest = readJsonSafe(manifestPath, null);
  const resolvedName = name || deriveDirLabel(realDir);
  return {
    id: id || manifest?.projectId || hash(realDir).slice(0, 12),
    name: resolvedName,
    dir: realDir,
    srsDir: resolveSrsDir(srsDir),
    ...(phases ? { phases, sharedPageIds } : {}),
    figmaFileKey,
    figmaTokenFile
  };
}

function phaseConfig(item, baseDir) {
  if (item.phases === undefined) return {};
  if (!item.phases || typeof item.phases !== 'object' || Array.isArray(item.phases)) {
    throw new Error('Expected phases keyed by phase name');
  }
  const ids = values => {
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !/^\d+[:-]\d+$/.test(v))) {
      throw new Error('Expected an array of Figma page IDs');
    }
    return values.map(normalizeNodeId);
  };
  const phases = Object.fromEntries(Object.entries(item.phases).map(([name, config]) => {
    const pageIds = ids(config?.pageIds);
    if (!name.trim() || !pageIds.length) throw new Error('Phase name and pageIds are required');
    const srsDir = config.srsDir ? resolveSrsDir(resolve(baseDir, config.srsDir)) : null;
    return [name, { pageIds, srsDir }];
  }));
  return { phases, sharedPageIds: ids(item.sharedPageIds ?? []) };
}

function loadProjectsFromConfig(configPath) {
  const resolvedConfig = resolve(configPath);
  if (!existsSync(resolvedConfig)) throw new Error(`MCP config file not found: ${resolvedConfig}`);
  const raw = JSON.parse(readFileSync(resolvedConfig, 'utf8'));
  const baseDir = dirname(resolvedConfig);
  const figmaTokenFile = raw.figmaTokenFile ? resolve(baseDir, raw.figmaTokenFile) : undefined;
  const list = [];
  if (Array.isArray(raw.projects)) {
    for (const item of raw.projects) {
      if (!item || typeof item.dir !== 'string') throw new Error('Invalid project entry in config: dir is required');
      list.push(buildProjectEntry({
        ...phaseConfig(item, baseDir),
        name: item.name,
        id: item.id || item.projectId,
        figmaFileKey: item.figmaFileKey,
        figmaTokenFile,
        dir: resolve(baseDir, item.dir),
        ...(typeof item.srsDir === 'string' && item.srsDir.trim() ? { srsDir: resolve(baseDir, item.srsDir) } : {})
      }));
    }
  } else if (raw.projects && typeof raw.projects === 'object') {
    for (const [name, value] of Object.entries(raw.projects)) {
      const dir = typeof value === 'string' ? value : value?.dir;
      const srsDir = typeof value === 'object' ? value?.srsDir : undefined;
      if (typeof dir !== 'string') throw new Error(`Invalid project entry "${name}" in config`);
      list.push(buildProjectEntry({
        name,
        ...phaseConfig(value, baseDir),
        id: typeof value === 'object' ? (value.id || value.projectId) : undefined,
        figmaFileKey: value?.figmaFileKey,
        figmaTokenFile,
        dir: resolve(baseDir, dir),
        ...(typeof srsDir === 'string' && srsDir.trim() ? { srsDir: resolve(baseDir, srsDir) } : {})
      }));
    }
  } else {
    throw new Error('MCP config must contain a "projects" array or object');
  }
  return list;
}

export function loadMcpProjects({ dirs = [], srsDirs = [], configPath = null, projectFilters = [], registryProjects = null } = {}) {
  let entries = [];
  if (configPath) entries.push(...loadProjectsFromConfig(configPath));
  for (const spec of dirs) {
    const parsed = parseDirSpec(spec);
    if (!parsed.dir) throw new Error(`Invalid --dir specification: ${spec}`);
    entries.push(buildProjectEntry({ name: parsed.name, dir: parsed.dir }));
  }
  if (!configPath && !dirs.length) {
    const registered = registryProjects ?? readProjects();
    for (const item of registered) {
      const exportDir = resolve(item.root, item.outputDir);
      if (existsSync(exportDir) && statSync(exportDir).isDirectory()) {
        entries.push(buildProjectEntry({
          name: basename(item.root),
          id: item.projectId,
          dir: exportDir
        }));
      }
    }
  }

  // Deduplicate by real dir and disambiguate duplicate names.
  const seenDirs = new Set();
  const unique = [];
  for (const entry of entries) {
    if (seenDirs.has(entry.dir)) continue;
    seenDirs.add(entry.dir);
    unique.push(entry);
  }
  const counts = new Map();
  for (const entry of unique) counts.set(entry.name, (counts.get(entry.name) || 0) + 1);
  const usedNames = new Set();
  for (const entry of unique) {
    if (counts.get(entry.name) > 1) {
      let candidate = `${entry.name}-${entry.id.slice(0, 6)}`;
      while (usedNames.has(candidate)) candidate += '_';
      entry.name = candidate;
    }
    usedNames.add(entry.name);
  }

  for (const spec of srsDirs) {
    const parsed = parseDirSpec(spec);
    if (!parsed.dir) throw new Error(`Invalid --srs-dir specification: ${spec}`);
    const resolvedSrs = resolveSrsDir(parsed.dir);
    if (parsed.name) {
      const target = unique.find(p => p.name === parsed.name || p.id === parsed.name || p.name.toLowerCase() === parsed.name.toLowerCase());
      if (!target) {
        throw new Error(`Project "${parsed.name}" for --srs-dir not found. Available: ${unique.map(p => p.name).join(', ') || 'none'}`);
      }
      target.srsDir = resolvedSrs;
    } else if (unique.length === 1) {
      unique[0].srsDir = resolvedSrs;
    } else {
      throw new Error('Multiple projects loaded; specify label with --srs-dir <project>=<path>.');
    }
  }

  if (projectFilters.length) {
    const filtered = [];
    for (const filter of projectFilters) {
      const lower = filter.toLowerCase();
      const match = unique.find(p => p.id === filter || p.name === filter || p.name.toLowerCase() === lower);
      if (!match) {
        const available = unique.map(p => `${p.name} (${p.id})`).join(', ') || 'none';
        throw new Error(`Project "${filter}" not found. Available: ${available}`);
      }
      if (!filtered.includes(match)) filtered.push(match);
    }
    entries = filtered;
  } else {
    entries = unique;
  }

  if (!entries.length) {
    throw new Error('No valid Figma export directories found. Pass --dir <label=path>, --config <file>, or register a project with figma-handoff init.');
  }
  return entries;
}

function defaultPreviewConverter({ sourcePath, destPath, maxDim, quality, dimensions, platform = process.platform }) {
  const needsResize = dimensions ? Math.max(dimensions.width, dimensions.height) > maxDim : true;
  if (platform === 'darwin') {
    try {
      const args = [...(needsResize ? ['-Z', String(maxDim)] : []), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), sourcePath, '--out', destPath];
      execFileSync('sips', args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15000 });
      if (existsSync(destPath)) return 'sips';
    } catch { /* try next converter */ }
  }
  try {
    const qscale = Math.max(2, Math.min(20, Math.round(31 - (quality / 100) * 29)));
    const vf = needsResize
      ? `scale='min(iw,${maxDim})':'min(ih,${maxDim})':force_original_aspect_ratio=decrease`
      : 'null';
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', sourcePath, '-frames:v', '1', '-vf', vf, '-q:v', String(qscale), destPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 15000
    });
    if (existsSync(destPath)) return 'ffmpeg';
  } catch { /* try next converter */ }

  for (const bin of ['magick', 'convert']) {
    try {
      const args = [sourcePath, ...(needsResize ? ['-resize', `${maxDim}x${maxDim}>`] : []), '-quality', String(quality), destPath];
      execFileSync(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15000 });
      if (existsSync(destPath)) return bin;
    } catch { /* try next converter */ }
  }

  try {
    const py = [
      'import sys',
      'from PIL import Image',
      'im = Image.open(sys.argv[1]).convert("RGB")',
      'max_dim = int(sys.argv[3])',
      'if max(im.size) > max_dim:',
      '    im.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)',
      'im.save(sys.argv[2], "JPEG", quality=int(sys.argv[4]), optimize=True)'
    ].join('\n');
    execFileSync('python3', ['-c', py, sourcePath, destPath, String(maxDim), String(quality)], {
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 15000
    });
    if (existsSync(destPath)) return 'python3-pil';
  } catch { /* no converter */ }

  return null;
}

export function createMcpStore({
  projects,
  cacheDir = process.env.FIGMA_HANDOFF_MCP_CACHE || join(tmpdir(), 'figma-handoff-mcp-cache'),
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  previewMaxDim = DEFAULT_PREVIEW_MAX_DIM,
  previewQuality = DEFAULT_PREVIEW_QUALITY,
  convertImage = defaultPreviewConverter
}) {
  if (!Array.isArray(projects) || !projects.length) throw new Error('At least one project is required');

  function resolveProject(projectQuery) {
    if (!projectQuery) {
      if (projects.length === 1) return projects[0];
      throw new Error(`Multiple projects configured (${projects.map(p => p.name).join(', ')}). Specify the "project" argument.`);
    }
    const q = String(projectQuery).trim();
    const match = projects.find(p => p.id === q || p.name === q)
      || projects.find(p => p.name.toLowerCase() === q.toLowerCase());
    if (!match) {
      throw new Error(`Unknown project "${projectQuery}". Available: ${projects.map(p => p.name).join(', ')}`);
    }
    return match;
  }

  function nodeReference(project, value) {
    if (typeof value !== 'string') return value;
    value = value.trim();
    if (!/^https?:/i.test(value)) return value;
    const { fileKey, nodeId } = parseExportUrl(value);
    if (!project.figmaFileKey || project.figmaFileKey !== fileKey) {
      throw new Error('Figma URL does not match the configured project file key.');
    }
    return nodeId;
  }

  // A node can occur in several platform exports. Only infer a phase on consensus.
  function detectPhase(project, reference, document) {
    if (!project.phases || !reference) return undefined;
    const id = normalizeNodeId(reference);
    const candidates = new Set();
    for (const [key, doc] of Object.entries(loadManifest(project).documents)) {
      if (document && ![key, docPlatform(key)].includes(document) &&
          !String(doc.name || doc.path).toLowerCase().includes(document.toLowerCase())) continue;
      const nodes = doc.nodes || {};
      const node = nodes[id] || Object.values(nodes).find(n => n.path === reference);
      if (!node?.path) continue;
      const contains = pageId => {
        const page = nodes[pageId];
        return page?.nodeType === 'PAGE' && (node.path === page.path || node.path.startsWith(page.path + '/'));
      };
      if (project.sharedPageIds.some(contains)) return undefined;
      const matches = Object.keys(project.phases).filter(name => project.phases[name].pageIds.some(contains));
      if (matches.length !== 1) return undefined;
      candidates.add(matches[0]);
    }
    return candidates.size === 1 ? [...candidates][0] : undefined;
  }

  function phaseForQuery(query, phase, nodeId) {
    const project = resolveProject(query);
    const reference = nodeReference(project, nodeId);
    if (phase === undefined && nodeId !== undefined && project.phases) {
      if (typeof reference !== 'string' || !/^\d+[:-]\d+$/.test(reference)) throw new Error('Expected a Figma node ID or URL.');
      phase = detectPhase(project, reference);
      if (!phase) throw new Error('Cannot determine a unique phase from nodeId. Specify phase explicitly.');
    }
    return phaseProject(query, phase);
  }

  function phaseProject(query, phase) {
    const project = resolveProject(query);
    if (phase === undefined) return project;
    if (typeof phase !== 'string' || !Object.hasOwn(project.phases ?? {}, phase)) {
      throw new Error(`Unknown phase "${phase}" for project "${project.name}". Check list_projects.`);
    }
    const config = project.phases[phase];
    return { ...project, phase, pageIds: [...config.pageIds, ...project.sharedPageIds], srsDir: config.srsDir };
  }

  function loadManifest(project) {
    const file = safePath(project.dir, 'export-manifest.json');
    const manifest = readJsonSafe(file, null);
    if (!manifest || typeof manifest.documents !== 'object') {
      throw new Error(`Missing or invalid export-manifest.json in ${project.name}`);
    }
    return manifest;
  }

  async function listFigmaComments({ project: projectQuery } = {}) {
    const project = resolveProject(projectQuery);
    const { figmaFileKey, figmaTokenFile } = project;
    if (!figmaFileKey) return { project: project.name, configured: false, threads: [] };

    let token;
    try {
      token = (figmaTokenFile ? readFileSync(figmaTokenFile, 'utf8') : process.env.FIGMA_API_KEY)?.trim();
    } catch {
      throw new Error('Could not read the configured Figma token file.');
    }
    if (!token) throw new Error('Configure figmaTokenFile or FIGMA_API_KEY with a Figma token that has file_comments:read.');

    let response;
    try {
      response = await fetch(`https://api.figma.com/v1/files/${encodeURIComponent(figmaFileKey)}/comments`, {
        headers: { 'X-Figma-Token': token },
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw new Error('Could not reach the Figma comments API.');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Figma comments request failed (HTTP ${response.status}).`);
    }
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data?.comments) || data.comments.some(comment => !comment || typeof comment.id !== 'string' || typeof comment.message !== 'string')) {
      throw new Error('Figma returned an invalid comments response.');
    }

    const comments = data.comments.map(comment => ({
      id: comment.id,
      parentId: comment.parent_id || null,
      author: comment.user?.handle || null,
      message: comment.message,
      createdAt: comment.created_at || null,
      resolvedAt: comment.resolved_at || null,
      orderId: comment.order_id ?? null,
      position: comment.client_meta ?? null,
      replies: []
    }));
    const roots = new Map(comments.filter(comment => !comment.parentId).map(comment => [comment.id, comment]));
    const threads = [];
    for (const comment of comments) {
      const root = roots.get(comment.parentId);
      if (root) root.replies.push(comment);
      else threads.push(comment);
    }
    return { project: project.name, configured: true, figmaFileKey, threads };
  }

  function docPlatform(docId) {
    const idx = docId.lastIndexOf(':');
    if (idx > 0) {
      const suffix = docId.slice(idx + 1);
      if (['android', 'ios', 'mobile', 'web'].includes(suffix)) return suffix;
    }
    return 'web';
  }

  function buildIndex(project) {
    const manifest = loadManifest(project);
    const documents = [];
    const allNodes = [];

    for (const [docId, doc] of Object.entries(manifest.documents || {})) {
      let nodes = doc?.nodes || {};
      if (project.pageIds) {
        const paths = project.pageIds.map(id => nodes[id])
          .filter(page => page?.nodeType === 'PAGE' && page.path).map(page => page.path);
        nodes = Object.fromEntries(Object.entries(nodes).filter(([, node]) =>
          paths.some(path => node.path === path || node.path?.startsWith(path + '/'))));
      }
      const childrenMap = new Map();
      for (const [nodeId, entry] of Object.entries(nodes)) {
        const pid = entry.parentId || null;
        if (!childrenMap.has(pid)) childrenMap.set(pid, []);
        childrenMap.get(pid).push(nodeId);
      }

      const depthCache = new Map();
      const computeDepth = id => {
        if (depthCache.has(id)) return depthCache.get(id);
        const entry = nodes[id];
        if (!entry) {
          depthCache.set(id, 0);
          return 0;
        }
        if (!entry.parentId || !nodes[entry.parentId]) {
          const pathDepth = typeof entry.path === 'string' ? Math.max(0, entry.path.split('/').length - 2) : 0;
          depthCache.set(id, pathDepth);
          return pathDepth;
        }
        const d = computeDepth(entry.parentId) + 1;
        depthCache.set(id, d);
        return d;
      };

      const docNodes = [];
      const platform = docPlatform(docId);
      for (const [nodeId, entry] of Object.entries(nodes)) {
        const childIds = childrenMap.get(nodeId) || [];
        const item = {
          documentId: docId,
          documentName: doc.name || doc.path,
          platform,
          nodeId,
          name: entry.name || nodeId,
          parentId: entry.parentId || null,
          path: entry.path,
          depth: computeDepth(nodeId),
          nodeType: entry.nodeType,
          order: entry.order,
          absoluteBounds: entry.absoluteBounds,
          relativeBounds: entry.relativeBounds,
          childCount: childIds.length
        };
        docNodes.push(item);
        allNodes.push(item);
      }
      documents.push({
        documentId: docId,
        name: doc.name || doc.path,
        path: doc.path,
        platform,
        nodeCount: docNodes.length
      });
    }
    return { manifest, documents, allNodes };
  }

  function inspectNodeFiles(project, relPath) {
    try {
      const dir = safePath(project.dir, relPath);
      if (!existsSync(dir)) return { exists: false, hasSpec: false, hasScreenshot: false, hasFlowNotes: false };
      return {
        exists: true,
        hasSpec: existsSync(safePath(project.dir, `${relPath}/spec.md`)) || existsSync(safePath(project.dir, `${relPath}/spec.json`)),
        hasScreenshot: existsSync(safePath(project.dir, `${relPath}/screenshot.png`)),
        hasFlowNotes: existsSync(safePath(project.dir, `${relPath}/flow_notes.md`))
      };
    } catch {
      return { exists: false, hasSpec: false, hasScreenshot: false, hasFlowNotes: false };
    }
  }

  function resolveTarget(project, pathOrId, documentFilter = null) {
    const raw = String(pathOrId || '').trim();
    if (!raw) throw new Error('path_or_id is required');
    const { allNodes } = buildIndex(project);

    const normalizedId = normalizeNodeId(raw);
    let matches = allNodes.filter(n => n.nodeId === raw || n.nodeId === normalizedId);
    if (!matches.length) {
      const normalizedPath = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      matches = allNodes.filter(n => n.path === normalizedPath);
    }

    if (documentFilter) {
      const docLower = String(documentFilter).trim().toLowerCase();
      matches = matches.filter(m =>
        m.documentId === documentFilter
        || m.documentId.toLowerCase() === docLower
        || m.documentName.toLowerCase().includes(docLower)
        || m.platform === docLower
      );
    }

    if (matches.length === 1) {
      const target = matches[0];
      const absDir = safePath(project.dir, target.path);
      if (!existsSync(absDir)) throw new Error(`Export folder does not exist on disk: ${target.path}`);
      return { ...target, absDir };
    }
    if (matches.length > 1) {
      const choices = matches.map(m => `${m.documentName} [${m.platform}] -> ${m.path}`).join('; ');
      throw new Error(`Multiple matches for "${pathOrId}". Specify "document" or exact "path": ${choices}`);
    }

    if (project.phase) throw new Error(`Target not found in ${project.name}/${project.phase}: ${pathOrId}`);

    // Fallback: direct relative path inside project export directory even if not listed in manifest.
    const cleanRel = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const absDir = safePath(project.dir, cleanRel);
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
      throw new Error(`Target not found in ${project.name}: ${pathOrId}`);
    }
    return {
      documentId: null,
      documentName: null,
      platform: null,
      nodeId: null,
      name: basename(absDir),
      parentId: null,
      path: cleanRel,
      depth: null,
      childCount: 0,
      absDir
    };
  }

  function loadSrsIndex(project) {
    if (!project.srsDir || !existsSync(project.srsDir)) return null;
    const manifestPath = safePath(project.srsDir, 'manifest.json');
    const manifest = readJsonSafe(manifestPath, null);
    const hasIndex = existsSync(safePath(project.srsDir, 'INDEX.md'));
    const hasComments = existsSync(safePath(project.srsDir, 'COMMENTS.md'));
    if (manifest && Array.isArray(manifest.sections)) {
      return {
        title: manifest.title || `${project.name} SRS`,
        version: manifest.version || 'unknown',
        updatedAt: manifest.updatedAt || 'unknown',
        sourceType: manifest.sourceType || null,
        hasIndex,
        hasComments,
        commentsCount: manifest.commentsCount ?? 0,
        sections: manifest.sections
      };
    }
    const sectionsDir = safePath(project.srsDir, 'sections');
    const sections = [];
    if (existsSync(sectionsDir) && statSync(sectionsDir).isDirectory()) {
      const mdFiles = readdirSync(sectionsDir).filter(f => f.endsWith('.md')).sort();
      mdFiles.forEach((f, idx) => {
        const text = readFileSync(safePath(project.srsDir, `sections/${f}`), 'utf8');
        const headingMatch = /^#{1,6}\s+(.+)$/m.exec(text);
        sections.push({
          index: idx + 1,
          id: f.slice(0, -3),
          title: headingMatch ? headingMatch[1].replace(/[*_`]+/g, '').trim() : f.slice(0, -3),
          ancestors: [],
          file: `sections/${f}`,
          headings: [],
          wordCount: text.split(/\s+/).filter(Boolean).length,
          summary: ''
        });
      });
    }
    return {
      title: `${project.name} SRS`,
      version: 'unknown',
      updatedAt: 'unknown',
      sourceType: null,
      hasIndex,
      hasComments,
      commentsCount: 0,
      sections
    };
  }

  function listProjects() {
    return projects.map(project => {
      let documents = [];
      let totalNodes = 0;
      try {
        const idx = buildIndex(project);
        documents = idx.documents;
        totalNodes = idx.allNodes.length;
      } catch { /* manifest optional in list_projects */ }
      let srs = null;
      try {
        srs = loadSrsIndex(project);
      } catch { /* ignore unreadable SRS metadata in list_projects */ }
      return {
        name: project.name,
        id: project.id,
        documents,
        totalNodes,
        ...(project.phases ? {
          sharedPageIds: project.sharedPageIds,
          phases: Object.fromEntries(Object.entries(project.phases).map(([name, config]) =>
            [name, { pageIds: config.pageIds, hasSrs: Boolean(config.srsDir) }]))
        } : {}),
        hasDesignSystemCatalog: existsSync(join(project.dir, 'DESIGN_SYSTEM_CATALOG.json')),
        hasFontsSetup: existsSync(join(project.dir, 'FONTS_SETUP.md')),
        hasSrs: Boolean(srs),
        ...(srs ? {
          srs: {
            title: srs.title,
            version: srs.version,
            updatedAt: srs.updatedAt,
            sectionCount: srs.sections.length,
            hasComments: srs.hasComments
          }
        } : {})
      };
    });
  }

  function listCanvasBounds({ project: projectQuery, phase, nodeId, document, scope, offset = 0 } = {}) {
    const project = phaseForQuery(projectQuery, phase, nodeId);
    const { allNodes } = buildIndex(project);
    const nodes = allNodes.filter(node => (!document || node.documentId === document) &&
      (!scope || node.path === scope || node.path.startsWith(scope + '/')));
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid bounds offset');
    const limit = 1000;
    const items = [];
    for (const node of nodes.slice(offset, offset + limit)) {
      const { documentId, path, nodeType, absoluteBounds, relativeBounds, parentId, order } = node;
      const item = { documentId, path, nodeType, absoluteBounds, relativeBounds, parentId, order };
      if (nodeType === 'PAGE' || nodeType === 'SECTION') {
        try {
          const file = safePath(project.dir, path + '/canvas_layers.json');
          if (existsSync(file)) item.layers = JSON.parse(readFileSync(file, 'utf8'));
        } catch { /* Older exports have no standalone layers. */ }
        items.push(item);
        continue;
      }
      try {
        const spec = JSON.parse(readFileSync(safePath(project.dir, node.path + '/spec.json'), 'utf8'));
        const { x = 0, y = 0, width, height } = spec.bounds ?? spec;
        if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
          items.push({ ...item, bounds: { x, y, width, height } });
        }
      } catch { /* Missing or unreadable specs use estimated positions in Canvas. */ }
    }
    return { ...(project.phase ? { phase: project.phase } : {}), items, nextOffset: offset + limit < nodes.length ? offset + limit : null };
  }

  function listTree({ project: projectQuery, phase, document, query, nodeId, depth, limit = DEFAULT_TREE_LIMIT, offset = 0 } = {}) {
    const project = phaseProject(projectQuery, phase);
    const { documents, allNodes } = buildIndex(project);
    const cap = Math.max(1, Math.min(1000, Number(limit) || DEFAULT_TREE_LIMIT));
    const start = Math.max(0, Number(offset) || 0);

    let items = allNodes;
    if (document) {
      const docLower = String(document).trim().toLowerCase();
      items = items.filter(n =>
        n.documentId === document
        || n.documentId.toLowerCase() === docLower
        || n.documentName.toLowerCase().includes(docLower)
        || n.platform === docLower
      );
    }

    let baseDepth = 0;
    if (nodeId) {
      nodeId = nodeReference(project, nodeId);
      if (phase === undefined) phase = detectPhase(project, nodeId, document);
      const norm = normalizeNodeId(nodeId);
      const roots = items.filter(n => n.nodeId === nodeId || n.nodeId === norm);
      if (!roots.length) throw new Error(`Node ID "${nodeId}" not found in ${project.name}`);
      const rootPaths = roots.map(r => r.path);
      baseDepth = Math.min(...roots.map(r => r.depth));
      items = items.filter(n => rootPaths.some(rp => n.path === rp || n.path.startsWith(rp + '/')));
    }

    if (depth !== undefined && depth !== null) {
      const maxDepth = Number(depth);
      if (!Number.isFinite(maxDepth) || maxDepth < 0) throw new Error('depth must be a non-negative number');
      items = items.filter(n => (n.depth - baseDepth) <= maxDepth);
    }

    if (query) {
      const qLower = String(query).trim().toLowerCase();
      items = items.filter(n => n.name.toLowerCase().includes(qLower) || n.path.toLowerCase().includes(qLower) || n.nodeId.toLowerCase().includes(qLower));
    }

    const totalMatched = items.length;
    const sliced = items.slice(start, start + cap).map(n => ({
      ...n,
      ...inspectNodeFiles(project, n.path)
    }));

    return {
      project: project.name, ...(phase ? { phase } : {}),
      documents,
      totalMatched,
      offset: start,
      returned: sliced.length,
      truncated: totalMatched > start + sliced.length,
      nodes: sliced
    };
  }

  function getFlowNotes({ project: projectQuery, phase, path_or_id, document } = {}) {
    const project = phaseProject(projectQuery, phase);
    const target = resolveTarget(project, nodeReference(project, path_or_id), document);
    if (phase === undefined) phase = detectPhase(project, target.path, target.documentId);
    const notesRel = `${target.path}/flow_notes.md`;
    const notesFile = safePath(project.dir, notesRel);
    const content = existsSync(notesFile) ? readFileSync(notesFile, 'utf8') : null;

    const ancestorNotes = [];
    const { allNodes } = buildIndex(project);
    const byId = new Map(allNodes.map(n => [`${n.documentId}:${n.nodeId}`, n]));
    const byPath = new Map(allNodes.map(n => [n.path, n]));
    const seen = new Set([target.path]);

    const collectAncestor = (ancestorPath, meta = null) => {
      if (!ancestorPath || seen.has(ancestorPath)) return;
      seen.add(ancestorPath);
      try {
        const pFile = safePath(project.dir, `${ancestorPath}/flow_notes.md`);
        if (existsSync(pFile)) {
          const node = meta || byPath.get(ancestorPath);
          ancestorNotes.push({
            nodeId: node?.nodeId || null,
            name: node?.name || basename(ancestorPath),
            path: ancestorPath,
            content: readFileSync(pFile, 'utf8')
          });
        }
      } catch { /* ignore invalid ancestor path */ }
    };

    let cur = target;
    while (cur?.parentId && cur.documentId) {
      const parent = byId.get(`${cur.documentId}:${cur.parentId}`);
      if (!parent || seen.has(parent.path)) break;
      collectAncestor(parent.path, parent);
      cur = parent;
    }

    // Fallback: walk ancestor folders along target.path (covers Selected-items exports where parentId is null).
    const parts = target.path.split('/').filter(Boolean);
    for (let len = parts.length - 1; len >= 2; len--) {
      collectAncestor(parts.slice(0, len).join('/'));
    }

    return {
      project: project.name, ...(phase ? { phase } : {}),
      nodeId: target.nodeId,
      name: target.name,
      path: target.path,
      documentName: target.documentName,
      platform: target.platform,
      hasFlowNotes: content !== null,
      content,
      ancestorNotes
    };
  }

  function readPngDimensionsFromFile(filePath) {
    const header = Buffer.alloc(24);
    const fd = openSync(filePath, 'r');
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, header, 0, 24, 0);
    } finally {
      closeSync(fd);
    }
    return readPngDimensions(header.subarray(0, bytesRead));
  }

  function loadImageFilePayload({ filePath, label, mimeType = 'image/png', mode, prebuiltCandidates = [] }) {
    if (!existsSync(filePath)) {
      return { image: null, warning: `${label} not found in this frame folder.` };
    }
    const stat = statSync(filePath);
    const dimensions = mimeType === 'image/png' ? readPngDimensionsFromFile(filePath) : null;
    const meta = { sizeBytes: stat.size, dimensions };

    if (mode === 'original') {
      if (stat.size <= maxImageBytes) {
        const originalBytes = readFileSync(filePath);
        return {
          meta,
          image: {
            mimeType,
            data: originalBytes.toString('base64'),
            mode: 'original',
            sizeBytes: stat.size
          },
          warning: null
        };
      }
      // Fall through to preview with explicit warning instead of crashing strict MCP clients.
      const fallback = loadImageFilePayload({ filePath, label, mimeType, mode: 'preview', prebuiltCandidates });
      return {
        meta,
        image: fallback.image,
        warning: `Original ${label} is ${(stat.size / (1024 * 1024)).toFixed(2)} MB (exceeds ${(maxImageBytes / (1024 * 1024)).toFixed(2)} MB MCP limit). ${fallback.image ? 'Returned compressed preview instead.' : fallback.warning}`
      };
    }

    for (const candidate of prebuiltCandidates) {
      if (existsSync(candidate.path)) {
        const bytes = readFileSync(candidate.path);
        if (bytes.length <= maxImageBytes) {
          return {
            meta,
            image: {
              mimeType: candidate.mimeType,
              data: bytes.toString('base64'),
              mode: 'preview',
              sizeBytes: bytes.length,
              source: 'prebuilt'
            },
            warning: null
          };
        }
      }
    }

    const attempts = [
      { maxDim: previewMaxDim, quality: previewQuality },
      { maxDim: Math.min(previewMaxDim, 1200), quality: Math.min(previewQuality, 70) }
    ];

    mkdirSync(cacheDir, { recursive: true });
    for (const attempt of attempts) {
      const key = hash(`${filePath}\0${stat.size}\0${stat.mtimeMs}\0${attempt.maxDim}\0${attempt.quality}`);
      const cachedPath = join(cacheDir, `${key}.jpg`);
      if (existsSync(cachedPath)) {
        const cachedBytes = readFileSync(cachedPath);
        if (cachedBytes.length <= maxImageBytes) {
          return {
            meta,
            image: {
              mimeType: 'image/jpeg',
              data: cachedBytes.toString('base64'),
              mode: 'preview',
              sizeBytes: cachedBytes.length,
              source: 'cache'
            },
            warning: null
          };
        }
      }
      const tmpOut = join(cacheDir, `${key}.${process.pid}.${Date.now()}.tmp.jpg`);
      const used = convertImage({
        sourcePath: filePath,
        destPath: tmpOut,
        maxDim: attempt.maxDim,
        quality: attempt.quality,
        dimensions
      });
      if (used && existsSync(tmpOut)) {
        const outBytes = readFileSync(tmpOut);
        if (outBytes.length <= maxImageBytes) {
          renameSync(tmpOut, cachedPath);
          return {
            meta,
            image: {
              mimeType: 'image/jpeg',
              data: outBytes.toString('base64'),
              mode: 'preview',
              sizeBytes: outBytes.length,
              source: used
            },
            warning: null
          };
        }
        try { unlinkSync(tmpOut); } catch { /* ignore cleanup error */ }
      } else {
        try { if (existsSync(tmpOut)) unlinkSync(tmpOut); } catch { /* ignore cleanup error */ }
        break;
      }
    }

    if (stat.size <= maxImageBytes) {
      const originalBytes = readFileSync(filePath);
      return {
        meta,
        image: {
          mimeType,
          data: originalBytes.toString('base64'),
          mode: 'original-fallback',
          sizeBytes: stat.size
        },
        warning: null
      };
    }

    return {
      meta,
      image: null,
      warning: `${label} is ${(stat.size / (1024 * 1024)).toFixed(2)} MB (> ${(maxImageBytes / (1024 * 1024)).toFixed(2)} MB limit) and no image resize tool (sips/ffmpeg/magick/python3-PIL) succeeded.`
    };
  }

  function loadScreenshotPayload(project, target, mode) {
    const screenshotRel = `${target.path}/screenshot.png`;
    const screenshotPath = safePath(project.dir, screenshotRel);
    const prebuiltCandidates = ['screenshot.preview.jpg', 'screenshot.preview.jpeg', 'screenshot.preview.webp'].map(candidate => ({
      path: safePath(project.dir, `${target.path}/${candidate}`),
      mimeType: candidate.endsWith('.webp') ? 'image/webp' : 'image/jpeg'
    }));
    return loadImageFilePayload({
      filePath: screenshotPath,
      label: 'screenshot.png',
      mimeType: 'image/png',
      mode,
      prebuiltCandidates
    });
  }

  function getFrame({
    project: projectQuery, phase,
    path_or_id,
    document,
    include_screenshot = false,
    include_json = false,
    max_spec_chars = DEFAULT_MAX_SPEC_CHARS
  } = {}) {
    const project = phaseProject(projectQuery, phase);
    const target = resolveTarget(project, nodeReference(project, path_or_id), document);
    if (phase === undefined) phase = detectPhase(project, target.path, target.documentId);

    const specMdPath = safePath(project.dir, `${target.path}/spec.md`);
    let specMd = existsSync(specMdPath) ? readFileSync(specMdPath, 'utf8') : null;
    const originalSpecChars = specMd ? specMd.length : 0;
    let specTruncated = false;
    const cap = Math.max(1000, Number(max_spec_chars) || DEFAULT_MAX_SPEC_CHARS);
    if (specMd && specMd.length > cap) {
      specMd = specMd.slice(0, cap);
      specTruncated = true;
    }

    const availableFiles = [];
    for (const file of ['spec.md', 'spec.json', 'screenshot.png', 'design_tokens.json', 'components_used.json', 'fonts_guide.json', 'assets_manifest.json', 'mobile_handoff.json', 'component_snippets.html', 'flow_notes.md']) {
      if (existsSync(safePath(project.dir, `${target.path}/${file}`))) availableFiles.push(file);
    }

    let screenshotMeta = null;
    const screenshotPath = safePath(project.dir, `${target.path}/screenshot.png`);
    if (existsSync(screenshotPath)) {
      const st = statSync(screenshotPath);
      const header = Buffer.alloc(24);
      const fd = openSync(screenshotPath, 'r');
      let bytesRead = 0;
      try {
        bytesRead = readSync(fd, header, 0, 24, 0);
      } finally {
        closeSync(fd);
      }
      screenshotMeta = {
        sizeBytes: st.size,
        dimensions: readPngDimensions(header.subarray(0, bytesRead))
      };
    }

    let jsonData = null;
    if (include_json) {
      jsonData = {};
      for (const file of ['spec.json', 'design_tokens.json', 'components_used.json', 'assets_manifest.json', 'mobile_handoff.json']) {
        const p = safePath(project.dir, `${target.path}/${file}`);
        if (existsSync(p)) jsonData[file] = JSON.parse(readFileSync(p, 'utf8'));
      }
    }

    let image = null;
    let imageWarning = null;
    const mode = include_screenshot === true ? 'preview' : include_screenshot;
    if (mode === 'preview' || mode === 'original') {
      const loaded = loadScreenshotPayload(project, target, mode);
      screenshotMeta = loaded.meta || screenshotMeta;
      image = loaded.image;
      imageWarning = loaded.warning;
    } else if (include_screenshot !== false && include_screenshot !== undefined && include_screenshot !== null && include_screenshot !== 'none') {
      throw new Error('include_screenshot must be false, "preview", "original", or true');
    }

    return {
      metadata: {
        project: project.name, ...(phase ? { phase } : {}),
        nodeId: target.nodeId,
        name: target.name,
        path: target.path,
        documentName: target.documentName,
        platform: target.platform,
        availableFiles,
        screenshot: screenshotMeta,
        specTruncated,
        originalSpecChars
      },
      specMd,
      jsonData,
      image,
      imageWarning
    };
  }

  function getAsset({
    project: projectQuery, phase,
    path_or_id,
    document,
    asset,
    mode = 'auto',
    include_base64 = false
  } = {}) {
    if (!['auto', 'preview', 'original'].includes(mode)) {
      throw new Error('mode must be "auto", "preview", or "original"');
    }
    const includeBase64 = Boolean(include_base64);
    const project = phaseProject(projectQuery, phase);
    const target = resolveTarget(project, nodeReference(project, path_or_id), document);
    if (phase === undefined) phase = detectPhase(project, target.path, target.documentId);

    const manifestPath = safePath(project.dir, `${target.path}/assets_manifest.json`);
    const hasManifest = existsSync(manifestPath);
    let manifestEntries = [];
    if (hasManifest) {
      const parsed = readJsonSafe(manifestPath, []);
      if (Array.isArray(parsed)) manifestEntries = parsed;
    }

    const assetsRoot = safePath(project.dir, `${target.path}/assets`);

    if (asset === undefined || asset === null) {
      let assets = manifestEntries;
      if (!hasManifest && existsSync(assetsRoot) && statSync(assetsRoot).isDirectory()) {
        assets = readdirSync(assetsRoot)
          .sort()
          .map(name => ({ filename: `assets/${name}` }));
      }
      return {
        kind: 'list',
        project: project.name, ...(phase ? { phase } : {}),
        frameNodeId: target.nodeId,
        frameName: target.name,
        framePath: target.path,
        documentName: target.documentName,
        platform: target.platform,
        hasManifest,
        count: assets.length,
        assets
      };
    }

    if (typeof asset !== 'string' || !asset.trim()) {
      throw new Error('asset must be a non-empty filename or nodeId');
    }

    const rawQuery = asset.trim();
    const normQuery = rawQuery.replace(/\\/g, '/').replace(/^\.\//, '');

    let matchedEntry = manifestEntries.find(e => e && typeof e.filename === 'string' && e.filename.replace(/\\/g, '/') === normQuery) || null;
    if (!matchedEntry && !normQuery.includes('/')) {
      matchedEntry = manifestEntries.find(e => e && typeof e.filename === 'string' && e.filename.replace(/\\/g, '/') === `assets/${normQuery}`) || null;
    }
    if (!matchedEntry) {
      const normId = normalizeNodeId(rawQuery);
      const idMatches = manifestEntries.filter(e => e && typeof e.nodeId === 'string' && (e.nodeId === rawQuery || e.nodeId === normId));
      if (idMatches.length > 1) {
        const choices = idMatches.map(m => m.filename).join(', ');
        throw new Error(`Multiple assets match nodeId "${rawQuery}" in ${target.path}. Specify filename: ${choices}`);
      }
      if (idMatches.length === 1) matchedEntry = idMatches[0];
    }

    const candidateRel = matchedEntry
      ? String(matchedEntry.filename || '')
      : (normQuery.startsWith('assets/') ? normQuery : `assets/${normQuery}`);
    const cleanRel = candidateRel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanRel.startsWith('assets/') || cleanRel === 'assets/') {
      throw new Error(`Invalid asset path "${candidateRel}": must be inside assets/`);
    }

    const absAssetPath = safePath(assetsRoot, cleanRel.slice('assets/'.length));
    if (!existsSync(absAssetPath) || !statSync(absAssetPath).isFile()) {
      throw new Error(`Asset not found in ${target.path}: ${cleanRel}`);
    }

    const ext = extname(absAssetPath).toLowerCase();
    const mimeType = ASSET_MIME_TYPES[ext] || 'application/octet-stream';
    const stat = statSync(absAssetPath);
    const metadata = {
      project: project.name, ...(phase ? { phase } : {}),
      frameNodeId: target.nodeId,
      frameName: target.name,
      framePath: target.path,
      documentName: target.documentName,
      platform: target.platform,
      filename: cleanRel,
      mimeType,
      sizeBytes: stat.size,
      ...(matchedEntry ? { manifestEntry: matchedEntry } : {})
    };

    if (mimeType === 'image/svg+xml') {
      if (stat.size > maxImageBytes) {
        throw new Error(`SVG asset "${cleanRel}" is ${(stat.size / (1024 * 1024)).toFixed(2)} MB (exceeds ${(maxImageBytes / (1024 * 1024)).toFixed(2)} MB MCP limit).`);
      }
      return {
        kind: 'svg',
        metadata,
        content: readFileSync(absAssetPath, 'utf8')
      };
    }

    if (mimeType.startsWith('image/')) {
      const imageMode = mode === 'auto' ? 'original' : mode;
      const loaded = loadImageFilePayload({
        filePath: absAssetPath,
        label: cleanRel,
        mimeType,
        mode: imageMode
      });
      const outMeta = {
        ...metadata,
        ...(loaded.meta?.dimensions ? { dimensions: loaded.meta.dimensions } : {}),
        ...(loaded.image ? { returnedMode: loaded.image.mode, returnedMimeType: loaded.image.mimeType, returnedSizeBytes: loaded.image.sizeBytes } : {}),
        ...(loaded.warning ? { warning: loaded.warning } : {}),
        ...(includeBase64 && loaded.image?.mode === 'original' ? { base64: loaded.image.data } : {})
      };
      if (includeBase64 && loaded.image?.mode !== 'original') {
        outMeta.base64Omitted = 'Raw base64 is only included when returning the original file within the MCP size limit.';
      }
      return {
        kind: 'image',
        metadata: outMeta,
        image: loaded.image
      };
    }

    if (stat.size > maxImageBytes) {
      throw new Error(`Asset "${cleanRel}" is ${(stat.size / (1024 * 1024)).toFixed(2)} MB (exceeds ${(maxImageBytes / (1024 * 1024)).toFixed(2)} MB MCP limit).`);
    }
    return {
      kind: 'binary',
      metadata: {
        ...metadata,
        ...(includeBase64
          ? { base64: readFileSync(absAssetPath).toString('base64') }
          : { base64Omitted: 'Pass include_base64: true to retrieve binary base64 bytes.' })
      }
    };
  }

  function getDesignSystem({ project: projectQuery, component, query, include_fonts = false, limit = DEFAULT_DESIGN_SYSTEM_LIMIT, offset = 0 } = {}) {
    const project = resolveProject(projectQuery);
    const catalogPath = safePath(project.dir, 'DESIGN_SYSTEM_CATALOG.json');
    const catalog = readJsonSafe(catalogPath, null);
    const fontsPath = safePath(project.dir, 'FONTS_SETUP.md');
    const fontsSetup = include_fonts && existsSync(fontsPath)
      ? readFileSync(fontsPath, 'utf8')
      : null;

    if (!catalog) {
      if (!fontsSetup) throw new Error(`No DESIGN_SYSTEM_CATALOG.json or FONTS_SETUP.md found in ${project.name}`);
      return { project: project.name, components: [], totalComponents: 0, fontsSetup };
    }

    const entries = Object.entries(catalog);
    if (component) {
      const target = String(component).trim().toLowerCase();
      const exact = entries.filter(([name]) => name.toLowerCase() === target);
      const matched = exact.length
        ? exact
        : entries.filter(([name]) => name.toLowerCase().includes(target));
      return {
        project: project.name,
        totalComponents: entries.length,
        matchedCount: matched.length,
        components: matched.map(([name, item]) => ({ name, ...item })),
        ...(fontsSetup ? { fontsSetup } : {})
      };
    }

    let summary = entries.map(([name, item]) => {
      const desc = typeof item.description === 'string' && item.description !== 'Shared Design System Component'
        ? item.description.slice(0, 120)
        : '';
      return {
        name,
        ...(desc ? { description: desc } : {}),
        totalUsageCount: item.totalUsageCount ?? 0,
        screensCount: Array.isArray(item.screensUsedIn) ? item.screensUsedIn.length : 0,
        variantsCount: Array.isArray(item.variantsEncountered) ? item.variantsEncountered.length : 0
      };
    });

    if (query) {
      const q = String(query).trim().toLowerCase();
      summary = summary.filter(item =>
        item.name.toLowerCase().includes(q)
        || (item.description && item.description.toLowerCase().includes(q))
      );
    }

    summary.sort((a, b) => b.totalUsageCount - a.totalUsageCount);
    const totalMatched = summary.length;
    const start = Math.max(0, Number(offset) || 0);
    const cap = Math.max(1, Math.min(500, Number(limit) || DEFAULT_DESIGN_SYSTEM_LIMIT));
    const sliced = summary.slice(start, start + cap);
    return {
      project: project.name,
      totalComponents: entries.length,
      totalMatched,
      offset: start,
      returned: sliced.length,
      truncated: start + sliced.length < totalMatched,
      components: sliced,
      ...(fontsSetup ? { fontsSetup } : {})
    };
  }

  function searchSpecs({ project: projectQuery, phase, nodeId, query, scope = 'all', limit = DEFAULT_SEARCH_LIMIT } = {}) {
    const project = phaseForQuery(projectQuery, phase, nodeId);
    phase = project.phase;
    const rawQuery = String(query || '').trim();
    if (!rawQuery) throw new Error('query is required');
    if (!['all', 'notes', 'specs'].includes(scope)) throw new Error('scope must be "all", "notes", or "specs"');
    const qLower = rawQuery.toLowerCase();
    const cap = Math.max(1, Math.min(100, Number(limit) || DEFAULT_SEARCH_LIMIT));

    const { allNodes } = buildIndex(project);
    const seenFiles = new Set();
    const matches = [];
    const targetFiles = scope === 'notes'
      ? ['flow_notes.md']
      : scope === 'specs'
        ? ['spec.md']
        : ['flow_notes.md', 'spec.md'];

    for (const node of allNodes) {
      if (matches.length >= cap) break;
      for (const fileName of targetFiles) {
        if (matches.length >= cap) break;
        const relFile = `${node.path}/${fileName}`;
        if (seenFiles.has(relFile)) continue;
        seenFiles.add(relFile);
        let absFile;
        try {
          absFile = safePath(project.dir, relFile);
        } catch { continue; }
        if (!existsSync(absFile)) continue;
        const text = readFileSync(absFile, 'utf8');
        if (!text.toLowerCase().includes(qLower)) continue;
        const lines = text.split(/\r?\n/);
        const snippets = [];
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(qLower)) {
            snippets.push({ line: i + 1, text: lines[i].trim().slice(0, 240) });
            if (snippets.length >= 3) break;
          }
        }
        matches.push({
          nodeId: node.nodeId,
          name: node.name,
          documentName: node.documentName,
          platform: node.platform,
          path: node.path,
          file: fileName,
          snippets
        });
      }
    }

    return {
      project: project.name, ...(phase ? { phase } : {}),
      query: rawQuery,
      scope,
      returned: matches.length,
      truncated: matches.length >= cap,
      matches
    };
  }

  function listSrs({ project: projectQuery, phase, nodeId, query, limit = DEFAULT_SRS_LIMIT, offset = 0 } = {}) {
    const project = phaseForQuery(projectQuery, phase, nodeId);
    phase = project.phase;
    const srs = loadSrsIndex(project);
    if (!srs) {
      return {
        project: project.name, ...(phase ? { phase } : {}),
        hasSrs: false,
        sections: []
      };
    }

    let filtered = srs.sections;
    if (query && String(query).trim()) {
      const q = String(query).trim().toLowerCase();
      filtered = filtered.filter(sec =>
        String(sec.id || '').toLowerCase().includes(q)
        || String(sec.title || '').toLowerCase().includes(q)
        || String(sec.summary || '').toLowerCase().includes(q)
        || (Array.isArray(sec.ancestors) && sec.ancestors.some(a => String(a).toLowerCase().includes(q)))
        || (Array.isArray(sec.headings) && sec.headings.some(h => String(h).toLowerCase().includes(q)))
      );
    }

    const start = Math.max(0, Number(offset) || 0);
    const cap = Math.max(1, Math.min(500, Number(limit) || DEFAULT_SRS_LIMIT));
    const sliced = filtered.slice(start, start + cap).map(sec => ({
      index: sec.index,
      id: sec.id,
      title: sec.title,
      ancestors: sec.ancestors || [],
      file: sec.file,
      headings: sec.headings || [],
      wordCount: sec.wordCount ?? 0,
      summary: sec.summary || ''
    }));

    return {
      project: project.name, ...(phase ? { phase } : {}),
      hasSrs: true,
      title: srs.title,
      version: srs.version,
      updatedAt: srs.updatedAt,
      sourceType: srs.sourceType,
      hasIndex: srs.hasIndex,
      hasComments: srs.hasComments,
      commentsCount: srs.commentsCount,
      totalSections: srs.sections.length,
      totalMatched: filtered.length,
      offset: start,
      returned: sliced.length,
      truncated: start + sliced.length < filtered.length,
      sections: sliced
    };
  }

  function extractSrsAssetRefs(markdown) {
    const refs = new Set();
    const mdRe = /!\[[^\]]*\]\((?:\.\.\/)?assets\/([^)\s]+)\)/g;
    const htmlRe = /<img\b[^>]*\bsrc=["'](?:\.\.\/)?assets\/([^"']+)["'][^>]*>/gi;
    let m;
    while ((m = mdRe.exec(markdown)) !== null) refs.add(m[1]);
    while ((m = htmlRe.exec(markdown)) !== null) refs.add(m[1]);
    return [...refs];
  }

  function getSrsSection({ project: projectQuery, phase, nodeId, section, max_chars = DEFAULT_MAX_SRS_CHARS } = {}) {
    const project = phaseForQuery(projectQuery, phase, nodeId);
    phase = project.phase;
    const srs = loadSrsIndex(project);
    if (!srs) throw new Error(`No SRS directory configured for project "${project.name}".`);
    const rawTarget = String(section || '').trim();
    if (!rawTarget) throw new Error('section is required (e.g. "INDEX.md", "COMMENTS.md", section id, or number).');

    const normalized = rawTarget.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    let relFile = null;
    let meta = null;

    if (normalized.toLowerCase() === 'index' || normalized.toLowerCase() === 'index.md') {
      relFile = 'INDEX.md';
      meta = { id: 'INDEX', title: `${srs.title} — Index`, ancestors: [], file: 'INDEX.md' };
    } else if (normalized.toLowerCase() === 'comments' || normalized.toLowerCase() === 'comments.md') {
      relFile = 'COMMENTS.md';
      meta = { id: 'COMMENTS', title: `${srs.title} — Review Comments`, ancestors: [], file: 'COMMENTS.md' };
    } else {
      const exact = srs.sections.find(s =>
        s.id === normalized
        || s.file === normalized
        || String(s.index) === normalized
        || `${s.id}.md` === normalized
      );
      if (exact) {
        relFile = exact.file;
        meta = exact;
      } else {
        const lower = normalized.toLowerCase();
        const partial = srs.sections.filter(s =>
          String(s.id || '').toLowerCase().includes(lower)
          || String(s.title || '').toLowerCase().includes(lower)
        );
        if (partial.length === 1) {
          relFile = partial[0].file;
          meta = partial[0];
        } else if (partial.length > 1) {
          throw new Error(`Multiple SRS sections match "${rawTarget}": ${partial.slice(0, 5).map(s => s.id).join(', ')}`);
        } else {
          throw new Error(`SRS section "${rawTarget}" not found in project "${project.name}".`);
        }
      }
    }

    const absFile = safePath(project.srsDir, relFile);
    if (!existsSync(absFile)) throw new Error(`SRS file not found on disk: ${relFile}`);
    const fullText = readFileSync(absFile, 'utf8');
    const cap = Math.max(500, Math.min(200_000, Number(max_chars) || DEFAULT_MAX_SRS_CHARS));
    const truncated = fullText.length > cap;
    const content = truncated ? fullText.slice(0, cap) : fullText;
    const assets = extractSrsAssetRefs(fullText);

    return {
      project: project.name, ...(phase ? { phase } : {}),
      id: meta.id,
      title: meta.title,
      ancestors: meta.ancestors || [],
      file: relFile,
      version: srs.version,
      updatedAt: srs.updatedAt,
      wordCount: meta.wordCount ?? fullText.split(/\s+/).filter(Boolean).length,
      truncated,
      originalChars: fullText.length,
      assets,
      content
    };
  }

  function getSrsAsset({ project: projectQuery, phase, nodeId, asset, mode = 'auto', include_base64 = false } = {}) {
    const project = phaseForQuery(projectQuery, phase, nodeId);
    phase = project.phase;
    if (!project.srsDir || !existsSync(project.srsDir)) {
      throw new Error(`No SRS directory configured for project "${project.name}".`);
    }
    const raw = String(asset || '').trim().replace(/\\/g, '/');
    if (!raw) throw new Error('asset filename is required.');
    const stripped = raw.replace(/^(?:\.\.\/)+/, '').replace(/^assets\//, '');
    if (!stripped || stripped.includes('/')) {
      throw new Error('Invalid SRS asset filename.');
    }
    const cleanRel = `assets/${stripped}`;
    const absAssetPath = safePath(project.srsDir, cleanRel);
    if (!existsSync(absAssetPath) || !statSync(absAssetPath).isFile()) {
      throw new Error(`SRS asset not found: ${cleanRel}`);
    }

    const ext = extname(absAssetPath).toLowerCase();
    const mimeType = ASSET_MIME_TYPES[ext] || 'application/octet-stream';
    const stat = statSync(absAssetPath);
    const metadata = {
      project: project.name, ...(phase ? { phase } : {}),
      filename: cleanRel,
      mimeType,
      sizeBytes: stat.size
    };

    if (mimeType === 'image/svg+xml') {
      if (stat.size > maxImageBytes) {
        throw new Error(`SRS SVG asset "${cleanRel}" exceeds MCP size limit.`);
      }
      return { kind: 'svg', metadata, content: readFileSync(absAssetPath, 'utf8') };
    }

    if (mimeType.startsWith('image/')) {
      const imageMode = mode === 'auto' ? 'original' : mode;
      const loaded = loadImageFilePayload({
        filePath: absAssetPath,
        label: cleanRel,
        mimeType,
        mode: imageMode
      });
      return {
        kind: 'image',
        metadata: {
          ...metadata,
          ...(loaded.meta?.dimensions ? { dimensions: loaded.meta.dimensions } : {}),
          ...(loaded.image ? { returnedMode: loaded.image.mode, returnedMimeType: loaded.image.mimeType, returnedSizeBytes: loaded.image.sizeBytes } : {}),
          ...(loaded.warning ? { warning: loaded.warning } : {}),
          ...(include_base64 && loaded.image?.mode === 'original' ? { base64: loaded.image.data } : {})
        },
        image: loaded.image
      };
    }

    throw new Error(`Unsupported SRS asset type: ${ext}`);
  }

  function searchSrs({ project: projectQuery, phase, nodeId, query, limit = DEFAULT_SEARCH_LIMIT } = {}) {
    const project = phaseForQuery(projectQuery, phase, nodeId);
    phase = project.phase;
    const srs = loadSrsIndex(project);
    if (!srs) throw new Error(`No SRS directory configured for project "${project.name}".`);
    const rawQuery = String(query || '').trim();
    if (!rawQuery) throw new Error('query is required');
    const qLower = rawQuery.toLowerCase();
    const cap = Math.max(1, Math.min(100, Number(limit) || DEFAULT_SEARCH_LIMIT));

    const targets = [
      ...(srs.hasComments ? [{ id: 'COMMENTS', title: 'Review Comments', file: 'COMMENTS.md', ancestors: [] }] : []),
      ...srs.sections,
      ...(srs.hasIndex ? [{ id: 'INDEX', title: 'Index', file: 'INDEX.md', ancestors: [] }] : [])
    ];

    const matches = [];
    for (const sec of targets) {
      if (matches.length >= cap) break;
      let absFile;
      try {
        absFile = safePath(project.srsDir, sec.file);
      } catch { continue; }
      if (!existsSync(absFile)) continue;
      const text = readFileSync(absFile, 'utf8');
      if (!text.toLowerCase().includes(qLower)) continue;
      const lines = text.split(/\r?\n/);
      const snippets = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(qLower)) {
          snippets.push({ line: i + 1, text: lines[i].trim().slice(0, 240) });
          if (snippets.length >= 3) break;
        }
      }
      matches.push({
        id: sec.id,
        title: sec.title,
        file: sec.file,
        ancestors: sec.ancestors || [],
        snippets
      });
    }

    return {
      project: project.name, ...(phase ? { phase } : {}),
      query: rawQuery,
      returned: matches.length,
      truncated: matches.length >= cap,
      matches
    };
  }

  return {
    projects,
    listProjects,
    listFigmaComments,
    listTree,
    listCanvasBounds,
    getFlowNotes,
    getFrame,
    getAsset,
    getDesignSystem,
    searchSpecs,
    listSrs,
    getSrsSection,
    getSrsAsset,
    searchSrs
  };
}
