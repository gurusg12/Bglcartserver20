import { db, inspectAndPreserveSuperAdmin } from '../connection.js';
import { migration001 } from './001_initial_schema.js';

const MIGRATIONS = [migration001];

export function runMigrations() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const applied = new Set(
    db.prepare(`SELECT id FROM schema_migrations`).all().map((r) => r.id)
  );

  for (const m of MIGRATIONS) {
    if (!applied.has(m.id)) {
      const tx = db.transaction(() => {
        m.up(db);
        db.prepare(`INSERT INTO schema_migrations (id) VALUES (?)`).run(m.id);
      });
      tx();
    }
  }

  return inspectAndPreserveSuperAdmin();
}

const isDirectRun = process.argv[1] && process.argv[1].endsWith('run.js');
if (isDirectRun) {
  const state = runMigrations();
  console.log('Migrations applied successfully.');
  console.log(JSON.stringify(state, null, 2));
}
