import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { FabricLedger } from './fabric-ledger.js';
import { OperationStore } from './operation-store.js';
import { CatalogService } from './catalog-service.js';
import { EventService } from './event-service.js';
import { OperationRunner } from './operation-runner.js';

// Inicializa os serviços e põe a API em escuta.
export async function start(): Promise<void> {
  const configPath = process.env.MEDLOG_API_CONFIG;
  if (!configPath) throw new Error('MEDLOG_API_CONFIG obrigatório.');
  const config = await loadConfig(configPath);
  const ledger = await FabricLedger.connect(config, Number(process.env.MEDLOG_COMMIT_TIMEOUT_MS ?? '30000'));
  let store: OperationStore;
  try { store = await OperationStore.open(config.operationStorePath); }
  catch (error) { ledger.close(); throw error; }
  // Um único executor: catálogo e eventos compartilham diário, serialização e reconciliação em /v1/operations.
  const operations = new OperationRunner(ledger, store);
  const app = createApp(config.identities, new CatalogService(ledger, store, operations), undefined, new EventService(ledger, operations));
  const server = app.listen(config.port, config.host);
  server.requestTimeout = 45_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.on('error', () => {
    ledger.close();
    void store.close().finally(() => { process.exitCode = 1; });
  });
  server.on('listening', () => process.stdout.write(JSON.stringify({ event: 'listening', host: config.host, port: config.port }) + '\n'));
  let stopping = false;
  // Encerra o servidor e libera as conexões e o diário uma única vez.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      ledger.close();
      void store.close().catch(() => { process.exitCode = 1; });
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
