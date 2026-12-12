package main

import "fmt"

// validation identifica erros de validação com o código público do contrato.
func validation(message string) error { return fmt.Errorf("MEDLOG_VALIDATION: %s", message) }
// forbidden sinaliza acesso negado.
func forbidden(message string) error  { return fmt.Errorf("MEDLOG_FORBIDDEN: %s", message) }
// notFound sinaliza ausência do registro.
func notFound() error                 { return fmt.Errorf("MEDLOG_NOT_FOUND: record not found") }
// alreadyExists indica que a chave já está ocupada.
func alreadyExists() error            { return fmt.Errorf("MEDLOG_ALREADY_EXISTS: record already exists") }
// idempotencyConflict indica repetição da operação com conteúdo divergente.
func idempotencyConflict() error {
	return fmt.Errorf("MEDLOG_IDEMPOTENCY_CONFLICT: operation reused with different content")
}

// insufficientStock sinaliza falta de estoque disponível.
func insufficientStock() error {
	return fmt.Errorf("MEDLOG_INSUFFICIENT_STOCK: saldo disponível insuficiente")
}
// referenceInvalid sinaliza uma referência inválida.
func referenceInvalid(message string) error {
	return fmt.Errorf("MEDLOG_REFERENCE_INVALID: %s", message)
}
// balanceExceeded indica que a quantidade excede o saldo.
func balanceExceeded(message string) error {
	return fmt.Errorf("MEDLOG_BALANCE_EXCEEDED: %s", message)
}

// legacyEventStock recusa nos métodos antigos o estoque movimentado por eventos.
func legacyEventStock() error {
	return validation("estoque registrado por evento deve ser movimentado por eventos")
}
