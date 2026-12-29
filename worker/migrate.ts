import type { SqlExec } from './db.ts';
import { SCHEMA_001_SQL } from './schema.generated.ts';

function splitSqlStatements(sqlText: string): string[] {
  const out: string[] = [];
  let current = '';
  let inSingle = false;
  let inComment = false;
  for (let i = 0; i < sqlText.length; i++) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];
    if (inComment) {
      if (ch === '\n') inComment = false;
      continue;
    }
    if (!inSingle && ch === '-' && next === '-') {
      inComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      current += ch;
      if (inSingle && next === "'") {
        current += next;
        i++;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (!inSingle && ch === ';') {
      const stmt = current.trim();
      if (stmt.length > 0) out.push(stmt);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

export function runMigrations(storage: { sql: SqlExec; transactionSync<T>(fn: () => T): T }): void {
  storage.sql.exec('PRAGMA foreign_keys = ON');
  storage.sql.exec('CREATE TABLE IF NOT EXISTS schema_version(v INTEGER PRIMARY KEY)');
  const applied = storage.sql
    .exec<{ v: number }>('SELECT v FROM schema_version WHERE v = 1')
    .toArray();
  if (applied.length > 0) {
    return;
  }
  const statements = splitSqlStatements(SCHEMA_001_SQL);
  storage.transactionSync(() => {
    for (const stmt of statements) {
      // Skip duplicate schema_version table creation or handle cleanly via IF NOT EXISTS
      storage.sql.exec(stmt);
    }
  });
}
