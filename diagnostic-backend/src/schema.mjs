// AX-M286 — schema loader/applier for the dedicated diagnostic D1 database.
import { readFileSync } from 'node:fs';

export const SCHEMA_PATH = new URL('../migrations/0001_diagnostic_init.sql', import.meta.url);

export function loadSchemaStatements() {
  const sql = readFileSync(SCHEMA_PATH, 'utf8');
  return sql
    .split(';')
    .map((statement) =>
      statement
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim()
    )
    .filter((statement) => statement.length > 0);
}

export async function applySchema(d1) {
  if (!d1 || typeof d1.query !== 'function') throw new Error('d1_client_required');
  const statements = loadSchemaStatements();
  for (const sql of statements) {
    await d1.query(sql);
  }
  return { statements: statements.length };
}
