// AX-M286 — dedicated diagnostic-only service entrypoint.
// Fails closed when configuration, schema, or storage is missing or unsafe.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createDiagnosticApp } from './src/app.mjs';
import { loadDiagnosticConfig } from './src/config.mjs';
import { createD1RestClient } from './src/d1-rest.mjs';
import { createDiagnosticRepository } from './src/repository.mjs';

export async function startDiagnosticServer(env = process.env) {
  let config;
  try {
    config = loadDiagnosticConfig(env);
  } catch (error) {
    process.stderr.write('DIAGNOSTIC_START_REFUSED ' + (error?.code || 'config_invalid') + '\n');
    process.exitCode = 1;
    return null;
  }
  const d1 = createD1RestClient({
    accountId: config.cloudflareAccountId,
    databaseId: config.d1DatabaseId,
    apiToken: config.d1ApiToken
  });
  const repository = createDiagnosticRepository(d1);
  try {
    await repository.assertSchema();
  } catch (error) {
    process.stderr.write('DIAGNOSTIC_START_REFUSED ' + (error?.code || 'store_unavailable') + '\n');
    process.exitCode = 1;
    return null;
  }
  const app = createDiagnosticApp({ config, repository });
  const server = createServer(app.handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '0.0.0.0', resolve);
  });
  process.stdout.write(
    JSON.stringify({
      event: 'listening',
      service: 'habitat-diagnostic',
      environment: config.environment,
      port: config.port
    }) + '\n'
  );
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startDiagnosticServer().catch(() => {
    process.stderr.write('DIAGNOSTIC_START_REFUSED internal_error\n');
    process.exit(1);
  });
}
