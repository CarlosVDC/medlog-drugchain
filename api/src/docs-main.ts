import express from 'express';
import { registerDocs } from './docs.js';

const app = express();
app.disable('x-powered-by');
registerDocs(app);
app.listen(3001, '127.0.0.1', () => {
  console.log('Swagger UI: http://127.0.0.1:3001/docs (somente documentação; API na porta 3000)');
});
