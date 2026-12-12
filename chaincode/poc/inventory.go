package main

import (
	"fmt"
	"sort"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

type InventoryItem struct {
	EntryID        string `json:"entryId"`
	MedicationID   string `json:"medicationId"`
	BatchCode      string `json:"batchCode"`
	Expiry         string `json:"expiry"`
	Quantity       int64  `json:"quantity"`
	Available      int64  `json:"available"`
	BlockedExpired int64  `json:"blockedExpired"`
}

type Inventory struct {
	Location string          `json:"location"`
	Items    []InventoryItem `json:"items"`
}

// GetInventory reports custody by receipt, preserving lot and medication identity.
// It never joins finance/patient collections or sums unlike medication units.
func (c *Contract) GetInventory(ctx contractapi.TransactionContextInterface, location string) (string, error) {
	if _, err := participant(ctx); err != nil {
		return "", err
	}
	if _, err := registeredUnit(ctx, location); err != nil {
		return "", err
	}
	allocations, err := stock(ctx, location)
	if err != nil {
		return "", err
	}
	timestamp, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return "", err
	}
	if timestamp == nil || timestamp.CheckValid() != nil {
		return "", validation("invalid proposal timestamp")
	}
	day := businessDay(timestamp.Seconds)
	entries := map[string]Entry{}
	items := map[string]InventoryItem{}
	for _, allocation := range allocations {
		entry, found := entries[allocation.EntryID]
		if !found {
			if err = read(ctx, "entry:"+allocation.EntryID, &entry); err != nil {
				return "", err
			}
			entries[allocation.EntryID] = entry
		}
		if entry.ID != allocation.EntryID || allocation.Start < 0 || allocation.End <= allocation.Start || allocation.End > entry.Quantity {
			return "", fmt.Errorf("invalid inventory allocation")
		}
		item, found := items[entry.ID]
		if !found {
			item = InventoryItem{EntryID: entry.ID, MedicationID: entry.Medication, BatchCode: entry.Batch, Expiry: entry.Expiry}
		}
		quantity := allocation.End - allocation.Start
		// Receipt-bound accumulation also avoids overflow without floating point.
		if item.Quantity > entry.Quantity-quantity {
			return "", fmt.Errorf("inventory exceeds receipt quantity")
		}
		item.Quantity += quantity
		if entry.Expiry < day {
			item.BlockedExpired += quantity
		} else {
			item.Available += quantity
		}
		items[entry.ID] = item
	}
	result := Inventory{Location: location, Items: []InventoryItem{}}
	for _, item := range items {
		result.Items = append(result.Items, item)
	}
	sort.Slice(result.Items, func(i, j int) bool { return result.Items[i].EntryID < result.Items[j].EntryID })
	return encode(result)
}
