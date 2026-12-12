// MedLog NET-05 isolated proof. See README.md for scope and responsibilities.
package main

import (
	"fmt"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"strings"
	"time"
)

func (c *Contract) Dispense(ctx contractapi.TransactionContextInterface, op, id, loc, raw string) (string, error) {
	who, e := participant(ctx)
	if e != nil {
		return "", e
	}
	if !who.Dispense || who.Location != loc {
		return "", forbidden("dispensation authorization denied")
	}
	done, d, e := operation(ctx, op)
	if e != nil || done {
		return d, e
	}
	if e = validID(id); e != nil {
		return "", e
	}
	if e = unique(ctx, "dispense:"+id); e != nil {
		return "", e
	}
	a, e := activeAllocations(ctx, raw)
	if e != nil {
		return "", e
	}
	have, e := stock(ctx, loc)
	if e != nil {
		return "", e
	}
	if _, e = consume(have, a); e != nil {
		return "", e
	}
	var p Patient
	if e = transient(ctx, "patient", &p); e != nil {
		return "", e
	}
	if !strings.HasPrefix(p.CPF, "SYNTHETIC-CPF-") || len(p.Salt) < 32 {
		return "", fmt.Errorf("proof accepts only synthetic patient identifier")
	}
	if e = applyDispense(ctx, who, id, loc, a, p); e != nil {
		return "", e
	}
	return finish(ctx, op, d)
}

// applyDispense grava o vínculo privado com o paciente sintético, baixa os
// intervalos da unidade e registra a dispensação pública sem CPF.
// Compartilhada por Dispense e pelo evento DISPENSACAO.
func applyDispense(ctx contractapi.TransactionContextInterface, who Identity, id, loc string, a []Allocation, p Patient) error {
	ts, e := ctx.GetStub().GetTxTimestamp()
	if e != nil {
		return e
	}
	p.DocType = "patientDispense"
	p.DispenseID = id
	p.LocationID = loc
	p.RecordedAt = time.Unix(ts.Seconds, 0).UTC().Format(time.RFC3339)
	if e = putPrivate(ctx, "patientsNetwork", id, p); e != nil {
		return e
	}
	if e = consumeStock(ctx, loc, a); e != nil {
		return e
	}
	return write(ctx, "dispense:"+id, Movement{id, loc, "", "DISPENSED", a, who.Name, ""})
}
