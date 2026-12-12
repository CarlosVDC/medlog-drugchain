package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

type catalogPage[T any] struct {
	Items               []T    `json:"items"`
	Bookmark            string `json:"bookmark"`
	FetchedRecordsCount int32  `json:"fetchedRecordsCount"`
}

// Paginated ranges are read-only and lexically ordered by the Fabric shim.
// https://github.com/hyperledger/fabric-chaincode-go/blob/v2.0.0/shim/interfaces.go
// A bookmark belongs to its prior query, and is never a total catalog count.
func listCatalog[T any](ctx contractapi.TransactionContextInterface, prefix string, pageSize int, bookmark string) (result string, err error) {
	if _, err = participant(ctx); err != nil {
		return "", err
	}
	if err = validPage(pageSize, bookmark); err != nil {
		return "", err
	}
	// ':' is followed by ';' in ASCII; this exclusive upper bound contains only
	// the simple-key namespace requested, with no unrelated ledger documents.
	endKey := strings.TrimSuffix(prefix, ":") + ";"
	iterator, metadata, err := ctx.GetStub().GetStateByRangeWithPagination(prefix, endKey, int32(pageSize), bookmark)
	if err != nil {
		return "", err
	}
	if iterator == nil {
		return "", fmt.Errorf("catalog iterator unavailable")
	}
	defer func() {
		if closeErr := iterator.Close(); err == nil && closeErr != nil {
			result, err = "", closeErr
		}
	}()
	if metadata == nil {
		return "", fmt.Errorf("catalog pagination metadata unavailable")
	}
	page := catalogPage[T]{Items: []T{}, Bookmark: metadata.Bookmark, FetchedRecordsCount: metadata.FetchedRecordsCount}
	previousKey := ""
	for iterator.HasNext() {
		record, nextErr := iterator.Next()
		if nextErr != nil {
			return "", nextErr
		}
		if record == nil || !strings.HasPrefix(record.Key, prefix) || (previousKey != "" && record.Key <= previousKey) || len(page.Items) >= pageSize {
			return "", fmt.Errorf("unexpected catalog range result")
		}
		previousKey = record.Key
		var item T
		if err = json.Unmarshal(record.Value, &item); err != nil {
			return "", err
		}
		page.Items = append(page.Items, item)
	}
	if int(page.FetchedRecordsCount) != len(page.Items) {
		return "", fmt.Errorf("catalog page count mismatch")
	}
	// CouchDB may repeat an end-of-range bookmark even on an empty page.
	// A short page has exhausted this range, so do not offer an endless next page.
	if page.FetchedRecordsCount < int32(pageSize) {
		page.Bookmark = ""
	}
	return encode(page)
}

// validPage limita páginas a 1..100 registros e bookmarks opacos UTF-8 de até 2.048 bytes.
func validPage(pageSize int, bookmark string) error {
	if pageSize < 1 || pageSize > 100 || len(bookmark) > 2048 || !utf8.ValidString(bookmark) {
		return validation("invalid pagination")
	}
	return nil
}

func (c *Contract) ListMedications(ctx contractapi.TransactionContextInterface, pageSize int, bookmark string) (string, error) {
	return listCatalog[Medication](ctx, "medication:", pageSize, bookmark)
}

func (c *Contract) ListUnits(ctx contractapi.TransactionContextInterface, pageSize int, bookmark string) (string, error) {
	return listCatalog[Unit](ctx, "unit:", pageSize, bookmark)
}
