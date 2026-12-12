package main

import (
	"fmt"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// SendTransfer baixa o estoque da origem e registra a remessa em trânsito.
func (c *Contract) SendTransfer(ctx contractapi.TransactionContextInterface, op, id, src, dst, raw string) (string, error) {
	who, e := participant(ctx)
	if e != nil {
		return "", e
	}
	if !who.Stock || who.Location != src {
		return "", forbidden("source authorization denied")
	}
	done, d, e := operation(ctx, op)
	if e != nil || done {
		return d, e
	}
	if e = validID(id); e != nil {
		return "", e
	}
	if e = checkTransfer(ctx, id, src, dst); e != nil {
		return "", e
	}
	a, e := activeAllocations(ctx, raw)
	if e != nil {
		return "", e
	}
	if e = applyTransfer(ctx, who, id, src, dst, a); e != nil {
		return "", e
	}
	return finish(ctx, op, d)
}

// checkTransfer exige destino cadastrado, ativo e diferente da origem, além de
// remessa ainda inexistente. Compartilhada por SendTransfer e TRANSFERENCIA_ENVIO.
func checkTransfer(ctx contractapi.TransactionContextInterface, id, src, dst string) error {
	destination, e := registeredUnit(ctx, dst)
	if e != nil {
		return e
	}
	if !destination.Active || src == dst {
		return validation("invalid destination")
	}
	return unique(ctx, "movement:"+id)
}

// applyTransfer baixa os intervalos da origem e grava a remessa em trânsito.
func applyTransfer(ctx contractapi.TransactionContextInterface, who Identity, id, src, dst string, a []Allocation) error {
	if e := consumeStock(ctx, src, a); e != nil {
		return e
	}
	return write(ctx, "movement:"+id, Movement{id, src, dst, "IN_TRANSIT", a, who.Name, ""})
}

// consumeStock remove intervalos explícitos do estoque da unidade.
func consumeStock(ctx contractapi.TransactionContextInterface, loc string, a []Allocation) error {
	have, e := stock(ctx, loc)
	if e != nil {
		return e
	}
	left, e := consume(have, a)
	if e != nil {
		return e
	}
	return write(ctx, "stock:"+loc, left)
}

// ConfirmTransfer incorpora a remessa ao estoque de destino e confirma o recebimento.
func (c *Contract) ConfirmTransfer(ctx contractapi.TransactionContextInterface, op, id string) (string, error) {
	who, e := participant(ctx)
	if e != nil {
		return "", e
	}
	var m Movement
	if e = read(ctx, "movement:"+id, &m); e != nil {
		return "", e
	}
	if !who.Stock || who.Location != m.Destination {
		return "", forbidden("destination authorization denied")
	}
	done, d, e := operation(ctx, op)
	if e != nil || done {
		return d, e
	}
	// Remessa de estoque criado por evento só é confirmada por TRANSFERENCIA_CONFIRMACAO.
	for _, x := range m.Allocations {
		var ent Entry
		if e = read(ctx, "entry:"+x.EntryID, &ent); e != nil {
			return "", e
		}
		if ent.EventID != "" {
			return "", legacyEventStock()
		}
	}
	if e = confirmMovement(ctx, who, id, m); e != nil {
		return "", e
	}
	return finish(ctx, op, d)
}

// confirmMovement acrescenta os intervalos da remessa ao estoque do destino,
// com a remessa como procedência, e marca a remessa como recebida.
func confirmMovement(ctx contractapi.TransactionContextInterface, who Identity, id string, m Movement) error {
	if m.Status != "IN_TRANSIT" {
		return fmt.Errorf("transfer already confirmed")
	}
	a, e := stock(ctx, m.Destination)
	if e != nil {
		return e
	}
	for _, x := range m.Allocations {
		x.ParentMovementID = id
		a = append(a, x)
	}
	m.Status = "RECEIVED"
	m.ConfirmedBy = who.Name
	if e = write(ctx, "stock:"+m.Destination, a); e != nil {
		return e
	}
	return write(ctx, "movement:"+id, m)
}
