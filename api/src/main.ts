import { start } from './server.js';

start().catch(() => {
  // Não imprimir exceptions do SDK/configuração: podem conter caminhos, certificados ou payloads.
  process.stderr.write(JSON.stringify({ event: 'startup_failed', code: 'STARTUP_FAILED' }) + '\n');
  process.exitCode = 1;
});
