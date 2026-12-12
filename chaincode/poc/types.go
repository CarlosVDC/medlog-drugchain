// MedLog NET-05 isolated proof. See README.md for scope and responsibilities.
package main

import (
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

type Contract struct{ contractapi.Contract }

type Allocation struct {
	EntryID          string `json:"entryId"`
	ParentMovementID string `json:"parentMovementId"`
	Start            int64  `json:"start"`
	End              int64  `json:"end"`
}

type Entry struct {
	ID         string `json:"id"`
	Medication string `json:"medication"`
	Batch      string `json:"batch"`
	Expiry     string `json:"expiry"`
	Quantity   int64  `json:"quantity"`
	// EventID liga a entrada ao evento RECEBIMENTO que a criou; vazio nas
	// entradas registradas por RegisterReceipt.
	EventID string `json:"eventId,omitempty"`
}

type Movement struct {
	ID          string       `json:"id"`
	Source      string       `json:"source"`
	Destination string       `json:"destination"`
	Status      string       `json:"status"`
	Allocations []Allocation `json:"allocations"`
	Author      string       `json:"author"`
	ConfirmedBy string       `json:"confirmedBy"`
}

type Finance struct {
	TotalCents int64  `json:"totalCents"`
	Currency   string `json:"currency"`
	Supplier   string `json:"supplier"`
	Document   string `json:"document"`
	Salt       string `json:"salt"`
}

type Patient struct {
	DocType    string `json:"docType"`
	CPF        string `json:"cpf"`
	Salt       string `json:"salt"`
	DispenseID string `json:"dispenseId"`
	LocationID string `json:"locationId"`
	RecordedAt string `json:"recordedAt"`
}

type Operation struct {
	OperationReceipt
	Digest string `json:"digest"`
}

type Identity struct {
	Location      string
	MSPID         string
	Finance       bool
	Purchase      bool
	Approve       bool
	Stock         bool
	Dispense      bool
	Audit         bool
	ManageCatalog bool
	Name          string
}
