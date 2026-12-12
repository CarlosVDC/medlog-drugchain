import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';

const require = createRequire(import.meta.url);
const assets = dirname(require.resolve('swagger-ui-dist/package.json'));
const specification = fileURLToPath(new URL('../../openapi.json', import.meta.url));

// Publica a documentação HTTP da API.
export function registerDocs(app: Express): void {
  app.get('/openapi.json', (_request, response) => response.sendFile(specification));
  app.get(['/docs', '/docs/'], (_request, response) => response.type('html').send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>MedLog API — Swagger UI</title><link rel="stylesheet" href="/docs/assets/swagger-ui.css"></head>
<body><div id="swagger-ui"></div><script src="/docs/assets/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',deepLinking:true,validatorUrl:null,persistAuthorization:false});</script></body></html>`));
  app.use('/docs/assets', express.static(assets, { index: false }));
}
