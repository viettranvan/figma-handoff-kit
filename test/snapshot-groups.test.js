import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SNAPSHOT_GROUP_NAMES, computeSnapshotGroupHashes, diffSnapshotGroups } from '../bin/snapshot-groups.js';

function makeScreenSnapshot(mutate) {
  const base = {
    version: 5,
    scale: 2,
    frameLocal: true,
    snapshot: {
      schemaVersion: 0,
      components: { '10:1': { key: 'k1', name: 'Button' } },
      componentSets: { '10:0': { key: 'ks1', name: 'ButtonSet' } },
      styles: { '20:1': { key: 'st1', name: 'Primary', styleType: 'FILL' } },
      document: {
        id: '1:2',
        name: 'Screen',
        type: 'FRAME',
        visible: true,
        absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 900 },
        paddingLeft: 16,
        fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }],
        interactions: [],
        children: [
          {
            id: '1:3',
            name: 'Title',
            type: 'TEXT',
            characters: 'Hello',
            style: { fontFamily: 'Inter', fontSize: 16 },
            absoluteBoundingBox: { x: 16, y: 16, width: 100, height: 24 }
          },
          {
            id: '1:4',
            name: 'CTA',
            type: 'INSTANCE',
            componentId: '10:1',
            componentProperties: { State: { type: 'VARIANT', value: 'Default' } },
            overrides: [{ id: '1:4', overriddenFields: ['characters'] }]
          }
        ]
      }
    }
  };
  if (mutate) mutate(base);
  return base;
}

test('computeSnapshotGroupHashes isolates each property group and ignores key order', () => {
  const baseline = makeScreenSnapshot();
  const baseGroups = computeSnapshotGroupHashes(JSON.stringify(baseline));
  assert.deepEqual(Object.keys(baseGroups), SNAPSHOT_GROUP_NAMES);

  // Reordered object keys produce identical group hashes
  const reordered = {
    snapshot: {
      document: {
        children: baseline.snapshot.document.children.map(child =>
          Object.fromEntries(Object.entries(child).reverse())
        ),
        ...Object.fromEntries(Object.entries(baseline.snapshot.document).filter(([k]) => k !== 'children').reverse())
      },
      styles: baseline.snapshot.styles,
      componentSets: baseline.snapshot.componentSets,
      components: baseline.snapshot.components,
      schemaVersion: baseline.snapshot.schemaVersion
    },
    frameLocal: baseline.frameLocal,
    scale: baseline.scale,
    version: baseline.version
  };
  assert.deepEqual(computeSnapshotGroupHashes(JSON.stringify(reordered)), baseGroups);

  const cases = [
    ['envelope', s => { s.scale = 3; }],
    ['structure', s => { s.snapshot.document.children[0].name = 'Heading'; }],
    ['layout', s => { s.snapshot.document.paddingLeft = 24; }],
    ['style', s => { s.snapshot.document.fills[0].color.r = 0.5; }],
    ['content', s => { s.snapshot.document.children[0].characters = 'Updated'; }],
    ['component_catalog', s => { s.snapshot.components['10:1'].name = 'PrimaryButton'; }],
    ['component', s => { s.snapshot.document.children[1].componentProperties.State.value = 'Hover'; }],
    ['interaction', s => { s.snapshot.document.interactions = [{ trigger: { type: 'ON_CLICK' } }]; }],
    ['other', s => { s.snapshot.document.futureExperimentalFlag = true; }]
  ];

  for (const [expectedGroup, mutate] of cases) {
    const mutated = makeScreenSnapshot(mutate);
    const nextGroups = computeSnapshotGroupHashes(JSON.stringify(mutated));
    assert.deepEqual(diffSnapshotGroups(baseGroups, nextGroups), [expectedGroup], `Expected only ${expectedGroup} to change`);
  }

  // Child reordering is captured in structure
  const reorderedChildren = makeScreenSnapshot(s => { s.snapshot.document.children.reverse(); });
  const changed = diffSnapshotGroups(baseGroups, computeSnapshotGroupHashes(JSON.stringify(reorderedChildren)));
  assert.ok(changed.includes('structure'));

  // Changing only a node ID affects only structure, not layout/style/content
  const renamedId = makeScreenSnapshot(s => { s.snapshot.document.children[0].id = '99:99'; });
  assert.deepEqual(diffSnapshotGroups(baseGroups, computeSnapshotGroupHashes(JSON.stringify(renamedId))), ['structure']);
});

test('computeSnapshotGroupHashes supports canvas snapshots and returns null for non-snapshot payloads', () => {
  assert.equal(computeSnapshotGroupHashes('not json'), null);
  assert.equal(computeSnapshotGroupHashes('123456789'), null);
  assert.equal(computeSnapshotGroupHashes(JSON.stringify({ hello: 'world' })), null);
  assert.equal(diffSnapshotGroups(null, {}), null);

  const makeCanvas = mutate => {
    const data = {
      version: 1,
      snapshots: [
        {
          id: '2:1',
          name: 'Arrow',
          nodeType: 'CONNECTOR',
          order: 0,
          bounds: { x: 10, y: 20, width: 100, height: 2 },
          connector: { start: { endpointNodeId: '1:2' }, end: { endpointNodeId: '1:3' } },
          snapshot: {
            schemaVersion: 0,
            components: {},
            componentSets: {},
            styles: {},
            document: { id: '2:1', name: 'Arrow', type: 'CONNECTOR', strokes: [{ type: 'SOLID' }] }
          }
        }
      ]
    };
    if (mutate) mutate(data);
    return computeSnapshotGroupHashes(JSON.stringify(data));
  };

  const base = makeCanvas();
  assert.deepEqual(Object.keys(base), SNAPSHOT_GROUP_NAMES);
  assert.deepEqual(diffSnapshotGroups(base, makeCanvas(d => { d.snapshots[0].bounds.x = 50; })), ['layout']);
  assert.deepEqual(diffSnapshotGroups(base, makeCanvas(d => { d.snapshots[0].snapshot.document.strokes = []; })), ['style']);
  assert.deepEqual(diffSnapshotGroups(base, makeCanvas(d => { d.snapshots[0].order = 1; })), ['structure']);
});
