package main

import "fmt"

// Stable public codes classify expected errors without reflecting caller input.
func validation(message string) error { return fmt.Errorf("MEDLOG_VALIDATION: %s", message) }
func forbidden(message string) error  { return fmt.Errorf("MEDLOG_FORBIDDEN: %s", message) }
func notFound() error                 { return fmt.Errorf("MEDLOG_NOT_FOUND: record not found") }
func alreadyExists() error            { return fmt.Errorf("MEDLOG_ALREADY_EXISTS: record already exists") }
func idempotencyConflict() error {
	return fmt.Errorf("MEDLOG_IDEMPOTENCY_CONFLICT: operation reused with different content")
}

// Códigos dos eventos (docs/eventos.md, seção 4). As mensagens são fixas e não
// repetem conteúdo recebido do chamador.
func insufficientStock() error {
	return fmt.Errorf("MEDLOG_INSUFFICIENT_STOCK: saldo disponível insuficiente")
}
func referenceInvalid(message string) error {
	return fmt.Errorf("MEDLOG_REFERENCE_INVALID: %s", message)
}
func balanceExceeded(message string) error {
	return fmt.Errorf("MEDLOG_BALANCE_EXCEEDED: %s", message)
}

// legacyEventStock recusa nos métodos antigos o estoque movimentado por eventos.
func legacyEventStock() error {
	return validation("estoque registrado por evento deve ser movimentado por eventos")
}
