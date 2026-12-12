package main

import (
	"encoding/json"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// signedParticipant uses the identity obtained by the peer from the signed
// proposal. No certificate CN, HTTP role or caller-supplied MSP grants authority.
func signedParticipant(ctx contractapi.TransactionContextInterface) (Identity, error) {
	ci := ctx.GetClientIdentity()
	msp, err := ci.GetMSPID()
	if err != nil || (msp != "Org1MSP" && msp != "Org2MSP") {
		return Identity{}, forbidden("application organization required")
	}
	cert, err := ci.GetX509Certificate()
	if err != nil || cert == nil {
		return Identity{}, forbidden("X509 application identity required")
	}
	for _, attr := range []string{"medlog.active", "medlog.participant"} {
		if err = ci.AssertAttributeValue(attr, "true"); err != nil {
			return Identity{}, forbidden("active application participant required")
		}
	}
	loc, found, err := ci.GetAttributeValue("medlog.location")
	if err != nil || !found || !validLocationID(loc) {
		return Identity{}, forbidden("signed location required")
	}
	id, err := ci.GetID()
	if err != nil || id == "" {
		return Identity{}, forbidden("application identity required")
	}
	who := Identity{Location: loc, MSPID: msp, Name: id}
	caps := []struct {
		name   string
		target *bool
	}{
		{"canPurchase", &who.Purchase}, {"canApprove", &who.Approve},
		{"canStock", &who.Stock}, {"canDispense", &who.Dispense},
		{"canFinanceRead", &who.Finance}, {"canAudit", &who.Audit},
		{"canManageCatalog", &who.ManageCatalog},
	}
	for _, cap := range caps {
		value, exists, e := ci.GetAttributeValue("medlog." + cap.name)
		if e != nil || (exists && value != "true" && value != "false") {
			return Identity{}, forbidden("invalid signed capability")
		}
		*cap.target = exists && value == "true"
	}
	// An incorrectly issued UBS capability cannot grant almox-only authority.
	if msp != "Org1MSP" {
		who.Purchase, who.Approve, who.Finance, who.ManageCatalog = false, false, false, false
	}
	return who, nil
}

func registeredUnit(ctx contractapi.TransactionContextInterface, loc string) (*Unit, error) {
	if !validLocationID(loc) {
		return nil, validation("invalid unit ID")
	}
	raw, err := ctx.GetStub().GetState("unit:" + loc)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, notFound()
	}
	var unit Unit
	if err = json.Unmarshal(raw, &unit); err != nil {
		return nil, err
	}
	return &unit, nil
}

func participant(ctx contractapi.TransactionContextInterface) (Identity, error) {
	who, err := signedParticipant(ctx)
	if err != nil {
		return Identity{}, err
	}
	unit, err := registeredUnit(ctx, who.Location)
	if err != nil {
		return Identity{}, forbidden("registered application location required")
	}
	if !unit.Active || unit.MSPID != who.MSPID {
		return Identity{}, forbidden("application location does not match identity")
	}
	return who, nil
}

func financeAuth(ctx contractapi.TransactionContextInterface) error {
	who, err := participant(ctx)
	if err != nil {
		return err
	}
	if !who.Finance {
		return forbidden("financial access denied")
	}
	return nil
}
