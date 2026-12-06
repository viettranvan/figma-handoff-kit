import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../figma-exporter-plugin/code.js', import.meta.url), 'utf8');
const slice = source.slice(
  source.indexOf('const EXCLUDED_PAGES_KEY'),
  source.indexOf('function getStatusInfo()')
);

function createContext(pages, stored = '') {
  let pluginData = stored;
  const ctx = {
    figma: {
      root: {
        children: pages,
        getPluginData: key => (key === 'figmaExportExcludedPages' ? pluginData : ''),
        setPluginData: (key, val) => { if (key === 'figmaExportExcludedPages') pluginData = val; }
      }
    }
  };
  vm.createContext(ctx);
  vm.runInContext(slice, ctx);
  return { ctx, getStored: () => pluginData };
}

test('default excluded pages skip Trash, Archived/Archive, and dash separators while keeping design pages', () => {
  const sapPages = [
    { id: '1:1', name: 'Cover' },
    { id: '1:2', name: '✅ Hi-fi Design v1.0' },
    { id: '1:3', name: '---' },
    { id: '1:4', name: 'Trash' }
  ];
  const { ctx: sap } = createContext(sapPages);
  assert.deepEqual([...sap.getExcludedPageIds()], ['1:3', '1:4']);

  const scbPages = [
    { id: '2:1', name: 'Cover' },
    { id: '2:2', name: 'Design v2.0' },
    { id: '2:3', name: 'Design v1.1' },
    { id: '2:4', name: 'Archived' },
    { id: '2:5', name: '────────' }
  ];
  const { ctx: scb } = createContext(scbPages);
  assert.deepEqual([...scb.getExcludedPageIds()], ['2:4', '2:5']);
});

test('explicit per-file excluded pages persist custom selections including empty array', () => {
  const pages = [
    { id: '1:1', name: 'Cover' },
    { id: '1:2', name: 'Design v1.1' },
    { id: '1:3', name: 'Archived' }
  ];
  const { ctx: custom } = createContext(pages, JSON.stringify(['1:1', '1:3']));
  assert.deepEqual([...custom.getExcludedPageIds()], ['1:1', '1:3']);

  const { ctx: includeAll } = createContext(pages, JSON.stringify([]));
  assert.deepEqual([...includeAll.getExcludedPageIds()], []);
});
