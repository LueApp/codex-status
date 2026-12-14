const day = 86400000;

export async function cleanup(db: D1Database, cutoff: number) {
  // Drain the oldest eligible records first. Leave parents with previews for a
  // later tick so ON DELETE CASCADE cannot exceed the preview deletion budget.
  const deletes = {
    previews: db
      .prepare(
        `DELETE FROM previews WHERE rowid IN (
           SELECT rowid FROM previews WHERE expires_at<=?
           ORDER BY expires_at LIMIT 25
         )`,
      )
      .bind(cutoff),
    sessions: db
      .prepare(
        `DELETE FROM sessions WHERE rowid IN (
           SELECT rowid FROM sessions WHERE expires_at<=?
           AND NOT EXISTS (SELECT 1 FROM previews WHERE session_hash=sessions.hash)
           ORDER BY expires_at LIMIT 25
         )`,
      )
      .bind(cutoff),
    oauth_states: db
      .prepare(
        `DELETE FROM oauth_states WHERE rowid IN (
           SELECT rowid FROM oauth_states WHERE expires_at<=?
           ORDER BY expires_at LIMIT 25
         )`,
      )
      .bind(cutoff),
    pairings: db
      .prepare(
        `DELETE FROM pairings WHERE rowid IN (
           SELECT rowid FROM pairings WHERE expires_at<=? AND (status!='approved' OR created_at<?)
           ORDER BY expires_at LIMIT 25
         )`,
      )
      .bind(cutoff, cutoff - day),
    rate_limits: db
      .prepare(
        `DELETE FROM rate_limits WHERE rowid IN (
           SELECT rowid FROM rate_limits WHERE expires_at<=?
           ORDER BY expires_at LIMIT 100
         )`,
      )
      .bind(cutoff),
    devices: db
      .prepare(
        `DELETE FROM devices WHERE rowid IN (
           SELECT rowid FROM devices WHERE revoked_at<?
           AND NOT EXISTS (SELECT 1 FROM previews WHERE device_id=devices.id)
           ORDER BY revoked_at LIMIT 25
         )`,
      )
      .bind(cutoff - 30 * day),
  };
  // Commit a receipt with the deletes. If saving the D1 metadata fails, the
  // NULL receipt distinguishes a missing measurement from zero writes.
  let batch;
  try {
    batch = await db.batch([
      db.prepare('INSERT INTO cleanup_runs (scheduled_at) VALUES (?)').bind(cutoff),
      db.prepare('DELETE FROM cleanup_runs WHERE id <= (SELECT MAX(id) FROM cleanup_runs) - 672'),
      ...Object.values(deletes),
    ]);
  } catch (error) {
    // A duplicate delivery fails the unique receipt insert and rolls back its batch.
    if (
      error instanceof Error &&
      error.message.includes('UNIQUE constraint failed: cleanup_runs.scheduled_at')
    )
      return;
    throw error;
  }
  const [receipt, , ...results] = batch;
  const writes = Object.fromEntries(
    Object.keys(deletes).map((table, index) => [table, results[index].meta.rows_written]),
  );
  await db
    .prepare('UPDATE cleanup_runs SET rows_written=? WHERE id=?')
    .bind(JSON.stringify(writes), receipt.meta.last_row_id)
    .run();
}
