// coord_messages mixes plain assignment instructions with structured reports.
// SQLite can evaluate predicates before filtering by kind, especially after an
// index upgrade. Guard extraction itself, independently of the query plan.
// Only SQL literals from the calling queries are accepted here.
export function messageField(
  alias: '' | 'd' | 'm' | 'r' | 'f',
  field: 'grant' | 'status' | 'brief' | 'followUpTo' | 'task' | 'revision' | 'text',
) {
  const column = alias ? alias + '.payload' : 'payload';
  return `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.${field}') END`;
}
