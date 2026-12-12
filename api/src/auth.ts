import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { OperatorConfig } from './config.js';
import { ApiError } from './errors.js';

// Confere o token e identifica o operador da requisição.
export function authenticate(identities: OperatorConfig[]): RequestHandler {
  const entries = identities.map((identity) => ({ identity, digest: Buffer.from(identity.tokenSha256, 'hex') }));
  return (request, response, next) => {
    const authorization = request.headers.authorization;
    if (typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)) {
      return next(new ApiError(401, 'UNAUTHENTICATED', 'Token de acesso válido obrigatório.'));
    }
    const digest = createHash('sha256').update(authorization.slice(7)).digest();
    let operator: OperatorConfig | undefined;
    for (const entry of entries) {
      if (timingSafeEqual(digest, entry.digest)) operator = entry.identity;
    }
    if (!operator) return next(new ApiError(401, 'UNAUTHENTICATED', 'Token de acesso válido obrigatório.'));
    response.locals.operator = operator;
    next();
  };
}
