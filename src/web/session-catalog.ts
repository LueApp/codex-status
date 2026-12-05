import type { SessionRow } from '../shared/sessions.js';

export type CatalogCursor = { created: string; collector: string; id: string };
export type CatalogPage = {
  sessions: SessionRow[];
  canRename?: boolean;
  total: number;
  nextCursor: CatalogCursor | null;
  syncs: { collectorId: string; completedAt: string }[];
  folders?: { path: string; count: number }[];
};

// The hosted UI can update before the independently installed machine service.
// Older services ignore `folder` and omit folder facets. Read all summary pages
// in that case so location filtering never silently uses just the first page.
export async function loadSessionCatalog(
  params: URLSearchParams,
  read: (params: URLSearchParams) => Promise<CatalogPage>,
): Promise<CatalogPage> {
  const first = await read(params);
  if (Array.isArray(first.folders)) return first;
  const allParams = new URLSearchParams(params);
  allParams.delete('folder');
  allParams.delete('cursor');
  allParams.set('search', '');
  let page = !params.get('search') && !params.get('cursor') ? first : await read(allParams);
  const sessions: SessionRow[] = [];
  const seen = new Set<string>();
  while (true) {
    sessions.push(...page.sessions);
    if (!page.nextCursor) break;
    const cursor = JSON.stringify(page.nextCursor);
    if (seen.has(cursor)) throw new Error('Session catalog repeated a page. Refresh the list.');
    seen.add(cursor);
    allParams.set('cursor', cursor);
    page = await read(allParams);
  }
  const locations = new Map<string, number>();
  for (const session of sessions) {
    const path = session.cwd || session.project;
    locations.set(path, (locations.get(path) ?? 0) + 1);
  }
  const search = (params.get('search') ?? '').trim().toLocaleLowerCase();
  const folder = params.get('folder');
  const matching = sessions.filter((session) => {
    const text = [
      session.title,
      session.preview,
      session.project,
      session.cwd,
      session.id,
      session.source,
      session.subagent?.nickname,
      session.subagent?.path,
      session.subagent?.parentThreadId,
    ].join(' ');
    return (
      (!folder || (session.cwd || session.project) === folder) &&
      text.toLocaleLowerCase().includes(search)
    );
  });
  let start = 0;
  const encoded = params.get('cursor');
  if (encoded) {
    const cursor = JSON.parse(encoded) as CatalogCursor;
    const index = matching.findIndex(
      (session) =>
        session.id === cursor.id &&
        session.collectorId === cursor.collector &&
        session.createdAt === cursor.created,
    );
    if (index < 0) throw new Error('Session catalog changed. Reload the newest sessions.');
    start = index + 1;
  }
  const selected = matching.slice(start, start + 40);
  const last = selected.at(-1);
  return {
    sessions: selected,
    total: matching.length,
    nextCursor:
      last && start + selected.length < matching.length
        ? { created: last.createdAt, collector: last.collectorId, id: last.id }
        : null,
    folders: [...locations]
      .map(([path, count]) => ({ path, count }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    syncs: page.syncs,
  };
}

export async function loadNativeWorkers(
  collector: string,
  parent: string,
  read: (params: URLSearchParams) => Promise<CatalogPage>,
) {
  const query = new URLSearchParams({ collector, search: parent, archived: 'all' });
  const workers = new Map<string, SessionRow>();
  const cursors = new Set<string>();
  while (true) {
    const page = await read(query);
    for (const session of page.sessions) {
      // Catalog search also matches mentions of the ID in titles and previews.
      if (session.collectorId === collector && session.subagent?.parentThreadId === parent)
        workers.set(session.id, session);
    }
    if (!page.nextCursor) break;
    const cursor = JSON.stringify(page.nextCursor);
    if (cursors.has(cursor))
      throw new Error('The session catalog repeated a page. Refresh the list.');
    cursors.add(cursor);
    query.set('cursor', cursor);
  }
  const active = (session: SessionRow) =>
    ['running', 'waitingForApproval', 'waitingForInput', 'open'].includes(
      session.subagent?.activity?.state ?? '',
    );
  return [...workers.values()].sort(
    (a, b) =>
      Number(a.archived) - Number(b.archived) ||
      Number(active(b)) - Number(active(a)) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id),
  );
}
