package main

import (
	"encoding/json"
	"fmt"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"math/big"
	"strings"
)

// GetStock consulta o estoque da localização.
func (c *Contract) GetStock(ctx contractapi.TransactionContextInterface, loc string) (string, error) {
	if _, e := participant(ctx); e != nil {
		return "", e
	}
	if _, e := registeredUnit(ctx, loc); e != nil {
		return "", e
	}
	a, e := stock(ctx, loc)
	if e != nil {
		return "", e
	}
	ts, e := ctx.GetStub().GetTxTimestamp()
	if e != nil {
		return "", e
	}
	day := businessDay(ts.Seconds)
	available := int64(0)
	blocked := int64(0)
	for _, x := range a {
		var ent Entry
		if e = read(ctx, "entry:"+x.EntryID, &ent); e != nil {
			return "", e
		}
		if ent.Expiry < day {
			blocked += x.End - x.Start
		} else {
			available += x.End - x.Start
		}
	}
	return encode(struct {
		Custody     int64        `json:"custody"`
		Blocked     int64        `json:"blockedExpired"`
		Location    string       `json:"location"`
		Available   int64        `json:"available"`
		Allocations []Allocation `json:"allocations"`
	}{quantity(a), blocked, loc, available, a})
}

// GetMovement busca uma movimentação pelo identificador.
func (c *Contract) GetMovement(ctx contractapi.TransactionContextInterface, id string) (string, error) {
	if _, e := participant(ctx); e != nil {
		return "", e
	}
	var m Movement
	if e := read(ctx, "movement:"+id, &m); e != nil {
		return "", e
	}
	return encode(m)
}

// GetTrace rastreia a origem dos intervalos movimentados.
func (c *Contract) GetTrace(ctx contractapi.TransactionContextInterface, id string) (string, error) {
	if _, e := participant(ctx); e != nil {
		return "", e
	}
	var m Movement
	if e := read(ctx, "dispense:"+id, &m); e != nil {
		return "", e
	}
	all := []Movement{m}
	// Cada ancestral contém apenas os intervalos relacionados a esta dispensação.
	for i := 0; i < len(all); i++ {
		if len(all) > 10000 {
			return "", fmt.Errorf("trace limit reached")
		}
		for _, a := range all[i].Allocations {
			if a.ParentMovementID != "" {
				var parent Movement
				if e := read(ctx, "movement:"+a.ParentMovementID, &parent); e != nil {
					return "", e
				}
				parent.Allocations = intersect(parent.Allocations, a)
				if len(parent.Allocations) == 0 {
					return "", fmt.Errorf("broken provenance")
				}
				all = append(all, parent)
			}
		}
	}
	return encode(all)
}

// GetPatientHistory consulta as dispensações associadas ao paciente.
func (c *Contract) GetPatientHistory(ctx contractapi.TransactionContextInterface) (string, error) {
	if _, e := participant(ctx); e != nil {
		return "", e
	}
	var q struct {
		CPF string `json:"cpf"`
	}
	if e := transient(ctx, "query", &q); e != nil {
		return "", e
	}
	if !strings.HasPrefix(q.CPF, "SYNTHETIC-CPF-") {
		return "", fmt.Errorf("synthetic query required")
	}
	selector, _ := json.Marshal(map[string]any{"selector": map[string]string{"docType": "patientDispense", "cpf": q.CPF}, "limit": 100})
	it, e := ctx.GetStub().GetPrivateDataQueryResult("patientsNetwork", string(selector))
	if e != nil {
		return "", e
	}
	defer it.Close()
	rows := []map[string]any{}
	for it.HasNext() {
		r, e := it.Next()
		if e != nil {
			return "", e
		}
		var p Patient
		if e = json.Unmarshal(r.Value, &p); e != nil {
			return "", e
		}
		var m Movement
		if e = read(ctx, "dispense:"+p.DispenseID, &m); e != nil {
			return "", e
		}
		rows = append(rows, map[string]any{"cpf": p.CPF, "dispenseId": p.DispenseID, "locationId": p.LocationID, "recordedAt": p.RecordedAt, "quantity": quantity(m.Allocations), "allocations": m.Allocations})
	}
	return encode(rows)
}

// GetEntryFinance consulta os dados financeiros privados da entrada.
func (c *Contract) GetEntryFinance(ctx contractapi.TransactionContextInterface, id string) (string, error) {
	if e := financeAuth(ctx); e != nil {
		return "", e
	}
	var f Finance
	if e := getPrivate(ctx, "financeAlmox", id, &f); e != nil {
		return "", e
	}
	return encode(f)
}

// GetDispenseCost calcula o custo dos intervalos dispensados.
func (c *Contract) GetDispenseCost(ctx contractapi.TransactionContextInterface, id string) (string, error) {
	if e := financeAuth(ctx); e != nil {
		return "", e
	}
	var m Movement
	if e := read(ctx, "dispense:"+id, &m); e != nil {
		return "", e
	}
	total := new(big.Int)
	for _, a := range m.Allocations {
		var ent Entry
		var f Finance
		if e := read(ctx, "entry:"+a.EntryID, &ent); e != nil {
			return "", e
		}
		if e := getPrivate(ctx, "financeAlmox", a.EntryID, &f); e != nil {
			return "", e
		}
		total.Add(total, big.NewInt(intervalCost(f.TotalCents, ent.Quantity, a.Start, a.End)))
	}
	if !total.IsInt64() {
		return "", fmt.Errorf("financial total exceeds int64 range")
	}
	return encode(map[string]any{"dispenseId": id, "costCents": total.Int64()})
}
