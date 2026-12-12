package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/hyperledger/fabric-chaincode-go/v2/shim"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"github.com/hyperledger/fabric-protos-go-apiv2/ledger/queryresult"
	"github.com/hyperledger/fabric-protos-go-apiv2/peer"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type pageIterator struct {
	rows     []*queryresult.KV
	position int
	closed   bool
	nextErr  error
	closeErr error
}

// HasNext indica se restam registros na página simulada.
func (i *pageIterator) HasNext() bool { return i.nextErr != nil || i.position < len(i.rows) }
// Next avança para o próximo registro simulado.
func (i *pageIterator) Next() (*queryresult.KV, error) {
	if i.nextErr != nil {
		return nil, i.nextErr
	}
	row := i.rows[i.position]
	i.position++
	return row, nil
}
// Close registra o encerramento do iterador.
func (i *pageIterator) Close() error { i.closed = true; return i.closeErr }

type frontendStub struct {
	*catalogStub
	iterator         *pageIterator
	metadata         *peer.QueryResponseMetadata
	rangeErr         error
	rangeCalls       int
	start, end, mark string
	pageSize         int32
	timestamp        *timestamppb.Timestamp
}

// GetStateByRangeWithPagination simula a leitura paginada por intervalo de chaves.
func (s *frontendStub) GetStateByRangeWithPagination(start, end string, size int32, bookmark string) (shim.StateQueryIteratorInterface, *peer.QueryResponseMetadata, error) {
	s.rangeCalls++
	s.start, s.end, s.pageSize, s.mark = start, end, size, bookmark
	return s.iterator, s.metadata, s.rangeErr
}
// GetTxTimestamp fornece a hora simulada da consulta.
func (s *frontendStub) GetTxTimestamp() (*timestamppb.Timestamp, error) { return s.timestamp, nil }

// frontendContext monta o contexto para as consultas da interface.
func frontendContext(t *testing.T) (*contractapi.TransactionContext, *frontendStub, *catalogIdentity) {
	t.Helper()
	ctx, original, identity := testCatalogContext()
	bootstrapTest(t, ctx, original)
	original.writes = 0
	stub := &frontendStub{catalogStub: original, iterator: &pageIterator{}, metadata: &peer.QueryResponseMetadata{}, timestamp: timestamppb.New(time.Date(2026, 9, 14, 1, 0, 0, 0, time.UTC))}
	ctx.SetStub(stub)
	return ctx, stub, identity
}

// TestCatalogPagesPreserveNamespaceBookmarkAndCount confere o prefixo das chaves, o marcador e a contagem da página.
func TestCatalogPagesPreserveNamespaceBookmarkAndCount(t *testing.T) {
	ctx, stub, _ := frontendContext(t)
	stub.iterator.rows = []*queryresult.KV{{Key: "medication:01", Value: []byte(`{"id":"01","name":"A"}`)}, {Key: "medication:02", Value: []byte(`{"id":"02","name":"B"}`)}}
	stub.metadata = &peer.QueryResponseMetadata{Bookmark: "opaque-next", FetchedRecordsCount: 2}
	raw, err := (&Contract{}).ListMedications(ctx, 2, "opaque-previous")
	if err != nil {
		t.Fatal(err)
	}
	var page catalogPage[Medication]
	if err = json.Unmarshal([]byte(raw), &page); err != nil {
		t.Fatal(err)
	}
	if stub.start != "medication:" || stub.end != "medication;" || stub.pageSize != 2 || stub.mark != "opaque-previous" || !stub.iterator.closed {
		t.Fatalf("incorrect pagination arguments or unclosed iterator: %+v", stub)
	}
	if len(page.Items) != 2 || page.Items[0].ID != "01" || page.Items[1].ID != "02" || page.Bookmark != "opaque-next" || page.FetchedRecordsCount != 2 || strings.Contains(raw, `"total"`) {
		t.Fatalf("incorrect page: %s", raw)
	}
	if stub.writes != 0 {
		t.Fatal("query wrote state")
	}
	ctx, stub, _ = frontendContext(t)
	stub.metadata.Bookmark = "opaque-end-repeated-by-couchdb"
	raw, err = (&Contract{}).ListUnits(ctx, 100, "")
	if err != nil || raw != `{"items":[],"bookmark":"","fetchedRecordsCount":0}` || stub.start != "unit:" || stub.end != "unit;" || !stub.iterator.closed {
		t.Fatalf("empty unit page: %s %v", raw, err)
	}
}

// TestCatalogPaginationRejectsInvalidInputAndIdentity testa a recusa de paginação ou identidade inválida.
func TestCatalogPaginationRejectsInvalidInputAndIdentity(t *testing.T) {
	for _, size := range []int{-1, 0, 101, 1 << 30} {
		ctx, stub, _ := frontendContext(t)
		_, err := (&Contract{}).ListUnits(ctx, size, "")
		assertCode(t, err, "MEDLOG_VALIDATION")
		if stub.rangeCalls != 0 {
			t.Fatal("invalid page size reached ledger iterator")
		}
	}
	for _, mark := range []string{strings.Repeat("a", 2049), string([]byte{0xff})} {
		ctx, stub, _ := frontendContext(t)
		_, err := (&Contract{}).ListMedications(ctx, 20, mark)
		assertCode(t, err, "MEDLOG_VALIDATION")
		if stub.rangeCalls != 0 {
			t.Fatal("invalid bookmark reached ledger iterator")
		}
	}
	ctx, stub, identity := frontendContext(t)
	identity.attrs["medlog.active"] = "false"
	_, err := (&Contract{}).ListUnits(ctx, 20, "")
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	_, err = (&Contract{}).GetInventory(ctx, "ALMOX")
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	if stub.rangeCalls != 0 || stub.writes != 0 {
		t.Fatal("denied read reached range iterator or wrote state")
	}
}

// TestCatalogIteratorClosesOnFailure verifica o fechamento do iterador após erro.
func TestCatalogIteratorClosesOnFailure(t *testing.T) {
	cases := map[string]func(*frontendStub){
		"next":              func(s *frontendStub) { s.iterator.nextErr = errors.New("iterator failed") },
		"decode":            func(s *frontendStub) { s.iterator.rows = []*queryresult.KV{{Key: "unit:A", Value: []byte("bad")}} },
		"foreign namespace": func(s *frontendStub) { s.iterator.rows = []*queryresult.KV{{Key: "entry:A", Value: []byte("{}")}} },
		"metadata missing":  func(s *frontendStub) { s.metadata = nil },
		"metadata count":    func(s *frontendStub) { s.metadata.FetchedRecordsCount = 1 },
		"close":             func(s *frontendStub) { s.iterator.closeErr = errors.New("close failed") },
		"unordered": func(s *frontendStub) {
			s.iterator.rows = []*queryresult.KV{{Key: "unit:B", Value: []byte("{}")}, {Key: "unit:A", Value: []byte("{}")}}
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			ctx, stub, _ := frontendContext(t)
			change(stub)
			if _, err := (&Contract{}).ListUnits(ctx, 20, ""); err == nil {
				t.Fatal("expected failure")
			}
			if !stub.iterator.closed || stub.writes != 0 {
				t.Fatal("iterator not closed or query wrote state")
			}
		})
	}
}

// TestInventoryGroupsOnlySameReceiptAndSeparatesExpired confere o agrupamento por recebimento e a separação dos vencidos.
func TestInventoryGroupsOnlySameReceiptAndSeparatesExpired(t *testing.T) {
	ctx, stub, identity := frontendContext(t)
	// Os participantes podem consultar o estoque de outras unidades cadastradas.
	ubs := Unit{CatalogMetadata: CatalogMetadata{ID: "UBS-A", Active: true}, UnitInput: UnitInput{Name: "A", Type: "UBS", MSPID: "Org2MSP"}}
	stub.state["unit:UBS-A"], _ = json.Marshal(ubs)
	identity.msp, identity.attrs["medlog.location"] = "Org2MSP", "UBS-A"
	entries := []Entry{{ID: "a", Medication: "medicine-a", Batch: "LOT-A", Expiry: "2026-09-13", Quantity: 50}, {ID: "b", Medication: "medicine-b", Batch: "LOT-B", Expiry: "2026-09-12", Quantity: 50}}
	for _, entry := range entries {
		stub.state["entry:"+entry.ID], _ = json.Marshal(entry)
	}
	allocations := []Allocation{{EntryID: "b", Start: 0, End: 5}, {EntryID: "a", Start: 10, End: 20}, {EntryID: "a", Start: 30, End: 35}}
	stub.state["stock:ALMOX"], _ = json.Marshal(allocations)
	raw, err := (&Contract{}).GetInventory(ctx, "ALMOX")
	if err != nil {
		t.Fatal(err)
	}
	var inventory Inventory
	if err = json.Unmarshal([]byte(raw), &inventory); err != nil {
		t.Fatal(err)
	}
	if inventory.Location != "ALMOX" || len(inventory.Items) != 2 {
		t.Fatalf("wrong inventory: %s", raw)
	}
	a, b := inventory.Items[0], inventory.Items[1]
	if a.EntryID != "a" || a.MedicationID != "medicine-a" || a.BatchCode != "LOT-A" || a.Quantity != 15 || a.Available != 15 || a.BlockedExpired != 0 || b.EntryID != "b" || b.Quantity != 5 || b.Available != 0 || b.BlockedExpired != 5 {
		t.Fatalf("receipt aggregation or UTC-03 expiry boundary incorrect: %s", raw)
	}
	for _, forbidden := range []string{"cpf", "supplier", "costCents", "totalCents", "salt", "parentMovementId"} {
		if strings.Contains(raw, forbidden) {
			t.Fatal("inventory exposed unnecessary/private field")
		}
	}
	if stub.writes != 0 {
		t.Fatal("inventory wrote state")
	}
	raw, err = (&Contract{}).GetInventory(ctx, "UBS-A")
	if err != nil || raw != `{"location":"UBS-A","items":[]}` {
		t.Fatalf("empty inventory: %s %v", raw, err)
	}
	_, err = (&Contract{}).GetInventory(ctx, "UBS-UNKNOWN")
	assertCode(t, err, "MEDLOG_NOT_FOUND")
}

// TestInventoryRejectsInvalidTimestampAndCorruptAllocation testa a recusa de data inválida ou alocação corrompida.
func TestInventoryRejectsInvalidTimestampAndCorruptAllocation(t *testing.T) {
	ctx, stub, _ := frontendContext(t)
	stub.timestamp = nil
	_, err := (&Contract{}).GetInventory(ctx, "ALMOX")
	assertCode(t, err, "MEDLOG_VALIDATION")
	ctx, stub, _ = frontendContext(t)
	stub.state["entry:a"], _ = json.Marshal(Entry{ID: "a", Medication: "m", Batch: "b", Expiry: "2030-01-01", Quantity: 10})
	for _, allocations := range [][]Allocation{{{EntryID: "a", Start: -1, End: 2}}, {{EntryID: "a", Start: 5, End: 11}}, {{EntryID: "a", Start: 0, End: 10}, {EntryID: "a", Start: 0, End: 1}}} {
		stub.state["stock:ALMOX"], _ = json.Marshal(allocations)
		if _, err := (&Contract{}).GetInventory(ctx, "ALMOX"); err == nil {
			t.Fatal("corrupt allocation accepted")
		}
	}
}
