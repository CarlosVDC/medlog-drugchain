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

// listCatalog pagina as chaves do catálogo em ordem lexical a partir do marcador da consulta.
func listCatalog[T any](ctx contractapi.TransactionContextInterface, prefix string, pageSize int, bookmark string) (result string, err error) {
	if _, err = participant(ctx); err != nil {
		return "", err
	}
	if err = validPage(pageSize, bookmark); err != nil {
		return "", err
	}
	// Como ';' sucede ':' em ASCII, o limite superior exclusivo restringe a consulta ao prefixo pedido.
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
	// O CouchDB pode repetir o marcador final. Uma página incompleta encerra a paginação.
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

// ListMedications pagina os medicamentos cadastrados.
func (c *Contract) ListMedications(ctx contractapi.TransactionContextInterface, pageSize int, bookmark string) (string, error) {
	return listCatalog[Medication](ctx, "medication:", pageSize, bookmark)
}

// ListUnits pagina as unidades cadastradas.
func (c *Contract) ListUnits(ctx contractapi.TransactionContextInterface, pageSize int, bookmark string) (string, error) {
	return listCatalog[Unit](ctx, "unit:", pageSize, bookmark)
}
