export class ApiError extends Error {
  // Associa a mensagem pública ao código de erro e ao status HTTP.
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const contractErrors: Record<string, [number, string, string]> = {
  MEDLOG_VALIDATION: [400, 'VALIDATION_ERROR', 'Dados inválidos para a operação.'],
  MEDLOG_FORBIDDEN: [403, 'FORBIDDEN', 'Identidade sem permissão para a operação.'],
  MEDLOG_ALREADY_EXISTS: [409, 'ALREADY_EXISTS', 'O registro já existe.'],
  MEDLOG_IDEMPOTENCY_CONFLICT: [409, 'IDEMPOTENCY_CONFLICT', 'A chave de idempotência já identifica outra operação.'],
  MEDLOG_NOT_FOUND: [404, 'NOT_FOUND', 'Registro não encontrado.'],
  // Eventos: conflito com o estado atual → 409; referência inaceitável no pedido → 422.
  MEDLOG_INSUFFICIENT_STOCK: [409, 'INSUFFICIENT_STOCK', 'Saldo insuficiente na unidade para a operação.'],
  MEDLOG_BALANCE_EXCEEDED: [409, 'BALANCE_EXCEEDED', 'Quantidade acima do saldo autorizado pela etapa anterior.'],
  MEDLOG_REFERENCE_INVALID: [422, 'REFERENCE_INVALID', 'Referência ausente, de tipo errado ou com cardinalidade errada.'],
};

// Traduz falhas do Fabric em erros públicos da API.
export function gatewayError(error: unknown): ApiError {
  // Mensagens externas são examinadas apenas para códigos conhecidos, nunca devolvidas ou registradas.
  const source = error as { message?: unknown; details?: { message?: unknown }[] } | undefined;
  const messages = [source?.message, ...(Array.isArray(source?.details) ? source.details.map((v) => v.message) : [])];
  for (const [prefix, [status, code, message]] of Object.entries(contractErrors)) {
    if (messages.some((value) => typeof value === 'string' && value.includes(prefix))) {
      return new ApiError(status, code, message);
    }
  }
  return new ApiError(503, 'LEDGER_UNAVAILABLE', 'Não foi possível consultar ou preparar a operação no ledger.');
}
