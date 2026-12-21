import { createHash } from 'node:crypto';

export const SNAPSHOT_GROUP_VERSION = 1;
export const SNAPSHOT_GROUP_NAMES = [
  'envelope',
  'structure',
  'layout',
  'style',
  'content',
  'component_catalog',
  'component',
  'interaction',
  'other'
];

const NODE_FIELD_GROUPS = {
  structure: [
    'id', 'name', 'type', 'visible', 'locked', 'isMask', 'maskType', 'booleanOperation'
  ],
  layout: [
    'absoluteBoundingBox', 'absoluteRenderBounds', 'relativeTransform', 'size', 'rotation',
    'preserveRatio', 'targetAspectRatio', 'uniformScaleFactor',
    'constraints', 'clipsContent', 'scrollBehavior', 'overflowDirection',
    'layoutVersion', 'layoutMode', 'layoutWrap', 'layoutAlign', 'layoutGrow', 'layoutPositioning',
    'layoutSizingHorizontal', 'layoutSizingVertical',
    'primaryAxisSizingMode', 'counterAxisSizingMode',
    'primaryAxisAlignItems', 'counterAxisAlignItems', 'counterAxisAlignContent',
    'itemSpacing', 'counterAxisSpacing', 'itemReverseZIndex',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'strokesIncludedInLayout',
    'gridAutoTracks', 'gridChildHorizontalAlign', 'gridChildVerticalAlign',
    'gridColumnAnchorIndex', 'gridColumnCount', 'gridColumnGap', 'gridColumnSpan', 'gridColumnsSizing',
    'gridItemsPositioning',
    'gridRowAnchorIndex', 'gridRowCount', 'gridRowGap', 'gridRowSpan', 'gridRowsSizing'
  ],
  style: [
    'fills', 'fillOverrideTable', 'background', 'backgroundColor',
    'strokes', 'strokeWeight', 'individualStrokeWeights', 'strokeAlign',
    'strokeCap', 'strokeJoin', 'strokeDashes', 'complexStrokeProperties',
    'effects', 'opacity', 'blendMode',
    'cornerRadius', 'rectangleCornerRadii', 'cornerSmoothing', 'arcData',
    'styles', 'boundVariables', 'explicitVariableModes'
  ],
  content: [
    'characters', 'style', 'characterStyleOverrides', 'styleOverrideTable',
    'lineTypes', 'lineIndentations'
  ],
  component: [
    'componentId', 'componentProperties', 'componentPropertyDefinitions',
    'componentPropertyReferences', 'overrides', 'exposedInstances', 'isExposedInstance'
  ],
  interaction: [
    'interactions', 'transitionNodeID', 'transitionDuration', 'transitionEasing',
    'exportSettings', 'annotations'
  ]
};

const NODE_FIELD_GROUP = new Map();
for (const [group, fields] of Object.entries(NODE_FIELD_GROUPS)) {
  for (const field of fields) NODE_FIELD_GROUP.set(field, group);
}

const CANVAS_ITEM_GROUP = new Map([
  ['id', 'structure'],
  ['name', 'structure'],
  ['nodeType', 'structure'],
  ['order', 'structure'],
  ['bounds', 'layout'],
  ['connector', 'layout']
]);

function updateCanonical(hasher, value) {
  if (value === null || value === undefined) {
    hasher.update('null');
    return;
  }
  if (typeof value !== 'object') {
    hasher.update(JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    hasher.update('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) hasher.update(',');
      updateCanonical(hasher, value[i]);
    }
    hasher.update(']');
    return;
  }
  hasher.update('{');
  const keys = Object.keys(value).sort();
  let first = true;
  for (const key of keys) {
    if (value[key] === undefined) continue;
    if (!first) hasher.update(',');
    first = false;
    hasher.update(JSON.stringify(key));
    hasher.update(':');
    updateCanonical(hasher, value[key]);
  }
  hasher.update('}');
}

function feed(hasher, scope, key, value) {
  hasher.update(JSON.stringify(scope));
  hasher.update('\x1f');
  hasher.update(JSON.stringify(key));
  hasher.update('\x1f');
  updateCanonical(hasher, value);
  hasher.update('\n');
}

function hashRestSnapshot(hashers, snapshot, prefix) {
  for (const key of Object.keys(snapshot).sort()) {
    if (key === 'document' || snapshot[key] === undefined) continue;
    const group = key === 'schemaVersion' ? 'envelope'
      : (key === 'components' || key === 'componentSets') ? 'component_catalog'
      : key === 'styles' ? 'style'
      : 'other';
    feed(hashers[group], `${prefix}snapshot`, key, snapshot[key]);
  }
  function visit(node, path) {
    if (!node || typeof node !== 'object') return;
    const scope = `${prefix}${path}`;
    for (const key of Object.keys(node).sort()) {
      const value = node[key];
      if (value === undefined) continue;
      if (key === 'children') {
        const order = Array.isArray(value) ? value.map(child => child?.id ?? null) : value;
        feed(hashers.structure, scope, 'childOrder', order);
        continue;
      }
      const group = NODE_FIELD_GROUP.get(key) || 'other';
      feed(hashers[group], scope, key, value);
    }
    if (Array.isArray(node.children)) {
      for (let i = 0; i < node.children.length; i++) visit(node.children[i], `${path}.${i}`);
    }
  }
  visit(snapshot.document, '0');
}

export function computeSnapshotGroupHashes(snapshotText) {
  if (typeof snapshotText !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(snapshotText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const isScreen = !!(parsed.snapshot && typeof parsed.snapshot === 'object' && parsed.snapshot.document && typeof parsed.snapshot.document === 'object');
  const isCanvas = Array.isArray(parsed.snapshots);
  if (!isScreen && !isCanvas) return null;

  const hashers = Object.fromEntries(SNAPSHOT_GROUP_NAMES.map(name => [name, createHash('sha256')]));
  if (isScreen) {
    for (const key of Object.keys(parsed).sort()) {
      if (key === 'snapshot' || parsed[key] === undefined) continue;
      feed(hashers.envelope, 'envelope', key, parsed[key]);
    }
    hashRestSnapshot(hashers, parsed.snapshot, '');
  } else {
    for (const key of Object.keys(parsed).sort()) {
      if (key === 'snapshots' || parsed[key] === undefined) continue;
      feed(hashers.envelope, 'envelope', key, parsed[key]);
    }
    feed(hashers.structure, 'canvas', 'count', parsed.snapshots.length);
    for (let i = 0; i < parsed.snapshots.length; i++) {
      const item = parsed.snapshots[i];
      if (!item || typeof item !== 'object') {
        feed(hashers.other, `canvas[${i}]`, 'value', item);
        continue;
      }
      for (const key of Object.keys(item).sort()) {
        if (key === 'snapshot' || item[key] === undefined) continue;
        const group = CANVAS_ITEM_GROUP.get(key) || 'other';
        feed(hashers[group], `canvas[${i}]`, key, item[key]);
      }
      if (item.snapshot && typeof item.snapshot === 'object' && item.snapshot.document && typeof item.snapshot.document === 'object') {
        hashRestSnapshot(hashers, item.snapshot, `canvas[${i}].`);
      } else if (item.snapshot !== undefined) {
        feed(hashers.other, `canvas[${i}]`, 'snapshot', item.snapshot);
      }
    }
  }

  return Object.fromEntries(SNAPSHOT_GROUP_NAMES.map(name => [name, hashers[name].digest('hex')]));
}

export function diffSnapshotGroups(previous, current) {
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return null;
  if (!current || typeof current !== 'object' || Array.isArray(current)) return null;
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  return [...keys].filter(key => previous[key] !== current[key]).sort();
}
