import { db, dbState, inspectAndPreserveSuperAdmin } from '../connection.js';

const status = inspectAndPreserveSuperAdmin();
const tables = db
  .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
  .all()
  .map((r) => r.name);

console.log(JSON.stringify({
  databasePath: dbState.path,
  existedBeforeBoot: dbState.existedBeforeBoot,
  adminStatus: status.adminStatus,
  adminId: status.adminId,
  tableCount: tables.length,
  tables,
}, null, 2));
