// MedLog NET-05 isolated proof. See README.md for scope and responsibilities.
package main

import (
	"encoding/json"
	"fmt"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

func read(ctx contractapi.TransactionContextInterface, key string, v any) error {
	b, e := ctx.GetStub().GetState(key)
	if e != nil {
		return e
	}
	if b == nil {
		return notFound()
	}
	return json.Unmarshal(b, v)
}

func write(ctx contractapi.TransactionContextInterface, key string, v any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	return ctx.GetStub().PutState(key, b)
}

func unique(ctx contractapi.TransactionContextInterface, key string) error {
	b, e := ctx.GetStub().GetState(key)
	if e != nil {
		return e
	}
	if b != nil {
		return alreadyExists()
	}
	return nil
}

func stock(ctx contractapi.TransactionContextInterface, loc string) ([]Allocation, error) {
	b, e := ctx.GetStub().GetState("stock:" + loc)
	if e != nil {
		return nil, e
	}
	a := []Allocation{}
	if b != nil {
		e = json.Unmarshal(b, &a)
	}
	return a, e
}

func transient(ctx contractapi.TransactionContextInterface, key string, v any) error {
	m, e := ctx.GetStub().GetTransient()
	if e != nil {
		return e
	}
	if len(m[key]) == 0 {
		return fmt.Errorf("private transient required")
	}
	if e = json.Unmarshal(m[key], v); e != nil {
		return fmt.Errorf("invalid private payload")
	}
	return nil
}

func putPrivate(ctx contractapi.TransactionContextInterface, col, key string, v any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	return ctx.GetStub().PutPrivateData(col, key, b)
}

func getPrivate(ctx contractapi.TransactionContextInterface, col, key string, v any) error {
	b, e := ctx.GetStub().GetPrivateData(col, key)
	if e != nil {
		return e
	}
	if b == nil {
		return fmt.Errorf("private record unavailable")
	}
	return json.Unmarshal(b, v)
}

func encode(v any) (string, error) { b, e := json.Marshal(v); return string(b), e }

func activeAllocations(ctx contractapi.TransactionContextInterface, raw string) ([]Allocation, error) {
	var a []Allocation
	if e := json.Unmarshal([]byte(raw), &a); e != nil {
		return nil, fmt.Errorf("invalid allocations")
	}
	ts, e := ctx.GetStub().GetTxTimestamp()
	if e != nil {
		return nil, e
	}
	day := businessDay(ts.Seconds)
	for _, x := range a {
		var ent Entry
		if e = read(ctx, "entry:"+x.EntryID, &ent); e != nil {
			return nil, e
		}
		if ent.Expiry < day {
			return nil, fmt.Errorf("expired batch")
		}
		// Estoque criado por RECEBIMENTO só sai por eventos; senão GetPositionAt
		// e TraceEvent, que reprocessam eventos, deixariam de bater com o estoque.
		if ent.EventID != "" {
			return nil, legacyEventStock()
		}
		if x.End > ent.Quantity {
			return nil, fmt.Errorf("allocation exceeds receipt")
		}
	}
	return a, nil
}
