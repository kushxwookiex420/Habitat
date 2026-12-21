// AX-M286 — apply the diagnostic-only schema to the dedicated diagnostic D1.
// Refuses production/staging D1 ids via loadDiagnosticConfig. Never prints tokens.
import { loadDiagnosticConfig } from '../src/config.mjs';
import { createD1RestClient } from '../src/d1-rest.mjs';
import { createDiagnosticRepository } from '../src/repository.mjs';
import { applySchema } from '../src/schema.mjs';

async function main() {
  let config;
  try {
    config = loadDiagnosticConfig(process.env);
  } catch (error) {
    process.stderr.write('SCHEMA_APPLY_REFUSED ' + (error?.code || 'config_invalid') + '\n');
    process.exit(1);
  }
  const d1 = createD1RestClient({
    accountId: config.cloudflareAccountId,
    databaseId: config.d1DatabaseId,
    apiToken: config.d1ApiToken
  });
  try {
    const applied = await applySchema(d1);
    const repository = createDiagnosticRepository(d1);
    const schema = await repository.assertSchema();
    process.stdout.write(
      JSON.stringify({ ok: true, statements: applied.statements, tables: schema.tables }) + '\n'
    );
  } catch (error) {
    process.stderr.write('SCHEMA_APPLY_FAILED ' + (error?.code || 'error') + '\n');
    process.exit(1);
  }
}

main();
