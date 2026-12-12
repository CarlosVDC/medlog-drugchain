package main

import (
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"time"
)

func catalogMetadata(ctx contractapi.TransactionContextInterface, id string, who Identity) (CatalogMetadata, error) {
	ts, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return CatalogMetadata{}, err
	}
	if ts == nil || ts.CheckValid() != nil {
		return CatalogMetadata{}, validation("invalid proposal timestamp")
	}
	return CatalogMetadata{ID: id, SchemaVersion: 1, RecordedAt: time.Unix(ts.Seconds, int64(ts.Nanos)).UTC().Format(time.RFC3339Nano), TransactionID: ctx.GetStub().GetTxID(), Author: Author{who.MSPID, who.Name}, Active: true}, nil
}

func (c *Contract) RegisterMedication(ctx contractapi.TransactionContextInterface, opID, id, payloadJSON string) (string, error) {
	who, err := participant(ctx)
	if err != nil {
		return "", err
	}
	if !who.ManageCatalog {
		return "", forbidden("catalog management denied")
	}
	if err = validID(id); err != nil {
		return "", err
	}
	in, err := medicationInput(payloadJSON)
	if err != nil {
		return "", err
	}
	done, digest, err := catalogOperation(ctx, opID, "RegisterMedication", id, in)
	if err != nil || done {
		return digest, err
	}
	if err = unique(ctx, "medication:"+id); err != nil {
		return "", err
	}
	meta, err := catalogMetadata(ctx, id, who)
	if err != nil {
		return "", err
	}
	if err = write(ctx, "medication:"+id, Medication{meta, in}); err != nil {
		return "", err
	}
	return finish(ctx, opID, digest)
}

func (c *Contract) GetMedication(ctx contractapi.TransactionContextInterface, id string) (string, error) {
	if _, err := participant(ctx); err != nil {
		return "", err
	}
	if err := validID(id); err != nil {
		return "", err
	}
	var record Medication
	if err := read(ctx, "medication:"+id, &record); err != nil {
		return "", err
	}
	return encode(record)
}

func (c *Contract) RegisterUnit(ctx contractapi.TransactionContextInterface, opID, id, payloadJSON string) (string, error) {
	who, err := signedParticipant(ctx)
	if err != nil {
		return "", err
	}
	if !who.ManageCatalog {
		return "", forbidden("catalog management denied")
	}
	if !validLocationID(id) {
		return "", validation("invalid unit ID")
	}
	in, err := unitInput(payloadJSON)
	if err != nil {
		return "", err
	}
	// A single CA-authorized Org1 manager may create its own initial ALMOX.
	// Both missing keys are read, so simultaneous bootstrap attempts conflict at
	// Fabric validation. This exception grants no other operation or location.
	bootstrap := false
	localRaw, err := ctx.GetStub().GetState("unit:" + who.Location)
	if err != nil {
		return "", err
	}
	if localRaw == nil {
		marker, e := ctx.GetStub().GetState("catalog:bootstrap")
		if e != nil {
			return "", e
		}
		if marker != nil || id != who.Location || in.Type != "ALMOX" || in.MSPID != who.MSPID {
			return "", forbidden("bootstrap requires own initial almox location")
		}
		bootstrap = true
	} else if _, err = participant(ctx); err != nil {
		return "", err
	}
	done, digest, err := catalogOperation(ctx, opID, "RegisterUnit", id, in)
	if err != nil || done {
		return digest, err
	}
	if err = unique(ctx, "unit:"+id); err != nil {
		return "", err
	}
	meta, err := catalogMetadata(ctx, id, who)
	if err != nil {
		return "", err
	}
	if err = write(ctx, "unit:"+id, Unit{meta, in}); err != nil {
		return "", err
	}
	if bootstrap {
		if err = write(ctx, "catalog:bootstrap", meta); err != nil {
			return "", err
		}
	}
	return finish(ctx, opID, digest)
}

func (c *Contract) GetUnit(ctx contractapi.TransactionContextInterface, id string) (string, error) {
	if _, err := participant(ctx); err != nil {
		return "", err
	}
	unit, err := registeredUnit(ctx, id)
	if err != nil {
		return "", err
	}
	return encode(unit)
}
