import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadNativeWorkers,
  loadSessionCatalog,
  type CatalogPage,
} from '../src/web/session-catalog.js';
import type { SessionRow } from '../src/shared/sessions.js';

const sessions: SessionRow[] = Array.from({ length: 85 }, (_, i) => ({
  id: `session-${i}`,
  collectorId: 'pc',
  title: `Saved ${i}`,
  preview: '100%_complete',
  project: 'project',
  cwd: i < 45 ? '/work/project' : '/archive/project',
  machine: 'PC',
  source: 'cli',
  archived: false,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  syncedAt: new Date(0).toISOString(),
  monitoredTaskId: null,
}));
const legacy = async (params: URLSearchParams): Promise<CatalogPage> => {
  assert.equal(params.get('collector'), 'pc');
  assert.equal(params.get('archived'), 'no');
  // Old services search titles but ignore folder filtering and omit facets.
  const matching = sessions.filter((s) => s.title.includes(params.get('search') ?? ''));
  const cursor = params.get('cursor');
  const start = cursor ? matching.findIndex((s) => s.id === JSON.parse(cursor).id) + 1 : 0;
  const rows = matching.slice(start, start + 40);
  const last = rows.at(-1)!;
  return {
    sessions: rows,
    total: matching.length,
    syncs: [],
    nextCursor:
      start + rows.length < matching.length
        ? { created: last.createdAt, collector: last.collectorId, id: last.id }
        : null,
  };
};
const query = (extra = {}) =>
  new URLSearchParams({ collector: 'pc', archived: 'no', search: '', ...extra });

test('older services expose accurate location counts across all catalog pages', async () => {
  const result = await loadSessionCatalog(query(), legacy);
  assert.equal(result.total, 85);
  assert.equal(result.sessions.length, 40);
  assert.deepEqual(result.folders, [
    { path: '/archive/project', count: 40 },
    { path: '/work/project', count: 45 },
  ]);
  const first = await loadSessionCatalog(query({ folder: '/work/project' }), legacy);
  const second = await loadSessionCatalog(
    query({ folder: '/work/project', cursor: JSON.stringify(first.nextCursor) }),
    legacy,
  );
  assert.equal(first.total, 45);
  assert.equal(second.sessions.length, 5);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.sessions, ...second.sessions].map((s) => s.id)).size, 45);
});
test('older services support folder-path and literal text search without losing facets', async () => {
  const result = await loadSessionCatalog(query({ search: ' /ARCHIVE/ ' }), legacy);
  assert.equal(result.total, 40);
  assert.equal(result.folders?.length, 2);
  assert.equal(
    (await loadSessionCatalog(query({ search: '%_complete', folder: '/work/project' }), legacy))
      .total,
    45,
  );
  assert.equal((await loadSessionCatalog(query({ search: 'not found' }), legacy)).total, 0);
});
test('new services keep server pagination and cancellation errors propagate', async () => {
  const expected = { ...(await legacy(query())), folders: [] };
  let requests = 0;
  assert.equal(
    await loadSessionCatalog(query(), async () => {
      requests++;
      return expected;
    }),
    expected,
  );
  assert.equal(requests, 1);
  await assert.rejects(
    loadSessionCatalog(query(), async () => {
      throw new Error('aborted');
    }),
    /aborted/,
  );
  await assert.rejects(
    loadSessionCatalog(query(), async () => legacy(query())),
    /repeated a page/,
  );
});

test('native worker list pages the exact machine and parent, ignoring text matches and duplicate entries', async () => {
  const child = { ...sessions[0], subagent: { parentThreadId: 'coordinator' } };
  const archived = { ...child, id: 'older', archived: true };
  const newest = { ...child, id: 'newest', updatedAt: new Date(9000).toISOString() };
  const cursor = { created: child.createdAt, collector: 'pc', id: child.id };
  const results = await loadNativeWorkers('pc', 'coordinator', async (params) => {
    assert.equal(params.get('collector'), 'pc');
    assert.equal(params.get('search'), 'coordinator');
    assert.equal(params.get('archived'), 'all');
    const next = params.get('cursor');
    if (next) assert.deepEqual(JSON.parse(next), cursor);
    return {
      sessions: next
        ? [child, newest]
        : [
            archived,
            child,
            sessions[1],
            { ...child, collectorId: 'other', title: 'Foreign' },
            { ...child, subagent: { parentThreadId: 'someone-else' }, title: 'Wrong parent' },
          ],
      total: 6,
      syncs: [],
      nextCursor: next ? null : cursor,
    };
  });
  assert.deepEqual(results, [newest, child, archived]);
  await assert.rejects(
    loadNativeWorkers('pc', 'coordinator', async () => ({
      sessions: [],
      total: 1,
      syncs: [],
      nextCursor: cursor,
    })),
    /repeated a page/,
  );
});
