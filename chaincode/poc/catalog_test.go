package main

import (
	"crypto/x509"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/hyperledger/fabric-chaincode-go/v2/pkg/cid"
	"github.com/hyperledger/fabric-chaincode-go/v2/shim"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// O simulador cobre leituras e escritas. Assinaturas, endosso e validação dependem da rede real.
type catalogStub struct {
	shim.ChaincodeStubInterface
	state     map[string][]byte
	args      [][]byte
	txID      string
	writes    int
	transient map[string][]byte
}

// GetState lê o estado simulado do catálogo.
func (s *catalogStub) GetState(k string) ([]byte, error) { return s.state[k], nil }
// PutState grava no catálogo simulado.
func (s *catalogStub) PutState(k string, v []byte) error {
	s.state[k] = append([]byte{}, v...)
	s.writes++
	return nil
}
// GetArgs devolve os argumentos simulados da chamada.
func (s *catalogStub) GetArgs() [][]byte                        { return s.args }
// GetTxID devolve o identificador da transação simulada.
func (s *catalogStub) GetTxID() string                          { return s.txID }
// GetTransient fornece os dados transitórios de teste.
func (s *catalogStub) GetTransient() (map[string][]byte, error) { return s.transient, nil }
// GetTxTimestamp fornece o instante da transação simulada.
func (s *catalogStub) GetTxTimestamp() (*timestamppb.Timestamp, error) {
	return &timestamppb.Timestamp{Seconds: 1789332000, Nanos: 123}, nil
}

type catalogIdentity struct {
	cid.ClientIdentity
	msp, id       string
	attrs         map[string]string
	noCertificate bool
	attrError     bool
}

// GetMSPID informa a organização simulada.
func (i *catalogIdentity) GetMSPID() (string, error) { return i.msp, nil }
// GetID devolve a identidade de teste.
func (i *catalogIdentity) GetID() (string, error)    { return i.id, nil }
// GetX509Certificate fornece o certificado simulado.
func (i *catalogIdentity) GetX509Certificate() (*x509.Certificate, error) {
	if i.noCertificate {
		return nil, nil
	}
	return &x509.Certificate{}, nil
}
// GetAttributeValue consulta um atributo da identidade simulada.
func (i *catalogIdentity) GetAttributeValue(k string) (string, bool, error) {
	if i.attrError {
		return "", false, fmt.Errorf("fixture read failure")
	}
	value, found := i.attrs[k]
	return value, found, nil
}
// AssertAttributeValue confere o valor esperado de um atributo.
func (i *catalogIdentity) AssertAttributeValue(k, v string) error {
	value, found, e := i.GetAttributeValue(k)
	if e != nil || !found || value != v {
		return fmt.Errorf("fixture assertion failure")
	}
	return nil
}

// testCatalogContext monta o contexto de transação para testes do catálogo.
func testCatalogContext() (*contractapi.TransactionContext, *catalogStub, *catalogIdentity) {
	stub := &catalogStub{state: map[string][]byte{}, txID: "tx-initial"}
	identity := &catalogIdentity{msp: "Org1MSP", id: "operator-a", attrs: map[string]string{"medlog.active": "true", "medlog.participant": "true", "medlog.location": "ALMOX", "medlog.canManageCatalog": "true", "medlog.canStock": "true", "medlog.canPurchase": "true"}}
	ctx := &contractapi.TransactionContext{}
	ctx.SetStub(stub)
	ctx.SetClientIdentity(identity)
	return ctx, stub, identity
}
// catalogArgs prepara os argumentos de cadastro do teste.
func catalogArgs(stub *catalogStub, method, op, id, payload string) {
	stub.args = [][]byte{[]byte(method), []byte(op), []byte(id), []byte(payload)}
}

const initialOp = "00000000000000000000000000000001"
const medicationOp = "00000000000000000000000000000002"
const medicationID = "10000000000000000000000000000001"
const initialUnit = `{"name":"Almoxarifado","type":"ALMOX","mspId":"Org1MSP"}`
const medicationJSON = `{"name":"Dipirona","activeIngredient":"Dipirona","strength":"500 mg","dosageForm":"Comprimido","unit":"comprimido"}`

// bootstrapTest prepara a unidade inicial do teste.
func bootstrapTest(t *testing.T, ctx *contractapi.TransactionContext, stub *catalogStub) {
	t.Helper()
	catalogArgs(stub, "RegisterUnit", initialOp, "ALMOX", initialUnit)
	if _, err := (&Contract{}).RegisterUnit(ctx, initialOp, "ALMOX", initialUnit); err != nil {
		t.Fatal(err)
	}
}
// assertCode confere o código público do erro.
func assertCode(t *testing.T, err error, code string) {
	t.Helper()
	if err == nil || !strings.HasPrefix(err.Error(), code+":") {
		t.Fatalf("expected %s, got %v", code, err)
	}
}

// TestCatalogSignedIdentityDenials verifica recusas por identidade assinada inválida.
func TestCatalogSignedIdentityDenials(t *testing.T) {
	changes := map[string]func(*catalogIdentity){
		"missing active":         func(i *catalogIdentity) { delete(i.attrs, "medlog.active") },
		"inactive":               func(i *catalogIdentity) { i.attrs["medlog.active"] = "false" },
		"not participant":        func(i *catalogIdentity) { delete(i.attrs, "medlog.participant") },
		"wrong organization":     func(i *catalogIdentity) { i.msp = "OutsiderMSP" },
		"missing location":       func(i *catalogIdentity) { delete(i.attrs, "medlog.location") },
		"missing capability":     func(i *catalogIdentity) { delete(i.attrs, "medlog.canManageCatalog") },
		"malformed capability":   func(i *catalogIdentity) { i.attrs["medlog.canManageCatalog"] = "TRUE" },
		"no certificate":         func(i *catalogIdentity) { i.noCertificate = true },
		"attribute read failure": func(i *catalogIdentity) { i.attrError = true },
		"missing identity":       func(i *catalogIdentity) { i.id = "" },
	}
	for name, change := range changes {
		t.Run(name, func(t *testing.T) {
			ctx, stub, id := testCatalogContext()
			change(id)
			catalogArgs(stub, "RegisterUnit", initialOp, "ALMOX", initialUnit)
			_, err := (&Contract{}).RegisterUnit(ctx, initialOp, "ALMOX", initialUnit)
			assertCode(t, err, "MEDLOG_FORBIDDEN")
			if stub.writes != 0 {
				t.Fatal("denied registration wrote state")
			}
		})
	}
}

// TestCatalogBootstrapIsLimitedToOwnFirstUnit restringe o cadastro inicial à primeira unidade do próprio participante.
func TestCatalogBootstrapIsLimitedToOwnFirstUnit(t *testing.T) {
	ctx, stub, identity := testCatalogContext()
	c := &Contract{}
	_, err := c.RegisterMedication(ctx, medicationOp, medicationID, medicationJSON)
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	_, err = c.RegisterUnit(ctx, initialOp, "OTHER", initialUnit)
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	bootstrapTest(t, ctx, stub)
	if stub.state["catalog:bootstrap"] == nil {
		t.Fatal("bootstrap marker missing")
	}
	before := stub.writes
	stub.txID = "tx-bootstrap-retry"
	if tx, err := c.RegisterUnit(ctx, initialOp, "ALMOX", initialUnit); err != nil || tx != "tx-initial" {
		t.Fatalf("bootstrap replay: %s %v", tx, err)
	}
	if stub.writes != before {
		t.Fatal("bootstrap replay wrote state")
	}
	identity.attrs["medlog.location"] = "OTHER"
	_, err = c.RegisterUnit(ctx, medicationOp, "OTHER", initialUnit)
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	if stub.writes != before {
		t.Fatal("second bootstrap wrote state")
	}
}

// TestCatalogCAOrganizationCannotBeOverridden verifica que o cliente não substitui a organização certificada.
func TestCatalogCAOrganizationCannotBeOverridden(t *testing.T) {
	ctx, stub, identity := testCatalogContext()
	bootstrapTest(t, ctx, stub)
	c := &Contract{}
	payload := `{"name":"UBS A","type":"UBS","mspId":"Org2MSP"}`
	catalogArgs(stub, "RegisterUnit", medicationOp, "UBS-A", payload)
	if _, err := c.RegisterUnit(ctx, medicationOp, "UBS-A", payload); err != nil {
		t.Fatal(err)
	}
	identity.msp = "Org2MSP"
	identity.attrs["medlog.location"] = "UBS-A"
	identity.attrs["medlog.canFinanceRead"] = "true"
	identity.attrs["medlog.canPurchase"] = "true"
	// Qualquer participante pode consultar a unidade pública da outra organização.
	if _, err := c.GetUnit(ctx, "ALMOX"); err != nil {
		t.Fatal(err)
	}
	_, err := c.RegisterMedication(ctx, initialOp, medicationID, medicationJSON)
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	assertCode(t, financeAuth(ctx), "MEDLOG_FORBIDDEN")
	who, err := participant(ctx)
	if err != nil || who.Purchase || who.ManageCatalog || who.Finance {
		t.Fatalf("Org2 inherited almox authority: %+v %v", who, err)
	}
	identity.attrs["medlog.location"] = "ALMOX"
	_, err = c.GetUnit(ctx, "ALMOX")
	assertCode(t, err, "MEDLOG_FORBIDDEN")
}

// TestMedicationReplayCanonicalContentAndScopedReceipt confere a repetição canônica e o isolamento do recibo por autor.
func TestMedicationReplayCanonicalContentAndScopedReceipt(t *testing.T) {
	ctx, stub, identity := testCatalogContext()
	bootstrapTest(t, ctx, stub)
	c := &Contract{}
	stub.txID = "tx-medication-original"
	catalogArgs(stub, "RegisterMedication", medicationOp, medicationID, medicationJSON)
	tx, err := c.RegisterMedication(ctx, medicationOp, medicationID, medicationJSON)
	if err != nil || tx != stub.txID {
		t.Fatalf("registration %s %v", tx, err)
	}
	before := stub.writes
	stub.txID = "tx-medication-retry"
	reordered := ` { "unit":"comprimido", "dosageForm":"Comprimido", "strength":"500 mg", "activeIngredient":"Dipirona", "name":"Dipirona" } `
	catalogArgs(stub, "RegisterMedication", medicationOp, medicationID, reordered)
	tx, err = c.RegisterMedication(ctx, medicationOp, medicationID, reordered)
	if err != nil || tx != "tx-medication-original" || stub.writes != before {
		t.Fatalf("canonical replay %s %v writes %d/%d", tx, err, stub.writes, before)
	}
	_, err = c.RegisterMedication(ctx, medicationOp, medicationID, strings.Replace(medicationJSON, "500 mg", "1 g", 1))
	assertCode(t, err, "MEDLOG_IDEMPOTENCY_CONFLICT")
	_, err = c.RegisterMedication(ctx, medicationOp, "20000000000000000000000000000001", medicationJSON)
	assertCode(t, err, "MEDLOG_IDEMPOTENCY_CONFLICT")
	_, err = c.RegisterUnit(ctx, medicationOp, "UBS-Z", `{"name":"UBS Z","type":"UBS","mspId":"Org2MSP"}`)
	assertCode(t, err, "MEDLOG_IDEMPOTENCY_CONFLICT")
	raw, err := c.GetOperation(ctx, medicationOp)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, "digest") || strings.Contains(raw, "Dipirona") {
		t.Fatal("operation query exposed input or digest")
	}
	var receipt OperationReceipt
	if err = json.Unmarshal([]byte(raw), &receipt); err != nil {
		t.Fatal(err)
	}
	if receipt.TransactionID != "tx-medication-original" || receipt.ResourceID != medicationID || receipt.ResourceType != "medication" || receipt.Method != "RegisterMedication" || receipt.Author.MSPID != "Org1MSP" || receipt.Author.ID != "operator-a" || receipt.SchemaVersion != 1 {
		t.Fatalf("wrong receipt %+v", receipt)
	}
	raw, err = c.GetMedication(ctx, medicationID)
	if err != nil {
		t.Fatal(err)
	}
	var medication Medication
	if err = json.Unmarshal([]byte(raw), &medication); err != nil {
		t.Fatal(err)
	}
	if !medication.Active || medication.TransactionID != "tx-medication-original" || medication.RecordedAt != "2026-09-13T20:40:00.000000123Z" {
		t.Fatalf("metadata not anchored in proposal: %+v", medication)
	}
	identity.id = "operator-b"
	_, err = c.GetOperation(ctx, medicationOp)
	assertCode(t, err, "MEDLOG_NOT_FOUND")
	// Outro autor pode reutilizar o ID da operação, mas não substituir o recurso existente.
	_, err = c.RegisterMedication(ctx, medicationOp, medicationID, medicationJSON)
	assertCode(t, err, "MEDLOG_ALREADY_EXISTS")
	if stub.writes != before {
		t.Fatal("conflict or denied query changed state")
	}
}

// TestCatalogInvalidPayloadsAreRejectedInChaincode confere a recusa de cadastros malformados no contrato.
func TestCatalogInvalidPayloadsAreRejectedInChaincode(t *testing.T) {
	bad := []string{"", "null", "[]", medicationJSON + " {}", strings.Replace(medicationJSON, `"name":"Dipirona"`, `"name":null`, 1), strings.Replace(medicationJSON, `"name":"Dipirona"`, `"name":"Dipirona","name":"Outro"`, 1), strings.Replace(medicationJSON, `"unit":"comprimido"`, `"unit":"comprimido","role":"admin"`, 1), strings.Replace(medicationJSON, "500 mg", strings.Repeat("x", 81), 1), strings.Replace(medicationJSON, "500 mg", `a\nb`, 1), strings.Replace(medicationJSON, `"unit":"comprimido"`, `"unit":""`, 1)}
	for n, payload := range bad {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			ctx, stub, _ := testCatalogContext()
			bootstrapTest(t, ctx, stub)
			before := stub.writes
			_, err := (&Contract{}).RegisterMedication(ctx, medicationOp, medicationID, payload)
			assertCode(t, err, "MEDLOG_VALIDATION")
			if stub.writes != before {
				t.Fatal("invalid payload wrote state")
			}
		})
	}
	ctx, stub, _ := testCatalogContext()
	bootstrapTest(t, ctx, stub)
	_, err := (&Contract{}).RegisterUnit(ctx, medicationOp, "UBS-A", `{"name":"UBS A","type":"UBS","mspId":"Org1MSP"}`)
	assertCode(t, err, "MEDLOG_VALIDATION")
	_, err = (&Contract{}).RegisterMedication(ctx, medicationOp, "not-an-opaque-id", medicationJSON)
	assertCode(t, err, "MEDLOG_VALIDATION")
}

// TestCatalogMissingRecordsAndInactiveUnit testa registros ausentes e unidade inativa.
func TestCatalogMissingRecordsAndInactiveUnit(t *testing.T) {
	ctx, stub, _ := testCatalogContext()
	bootstrapTest(t, ctx, stub)
	c := &Contract{}
	_, err := c.GetMedication(ctx, medicationID)
	assertCode(t, err, "MEDLOG_NOT_FOUND")
	_, err = c.GetUnit(ctx, "UBS-UNKNOWN")
	assertCode(t, err, "MEDLOG_NOT_FOUND")
	var unit Unit
	if err = json.Unmarshal(stub.state["unit:ALMOX"], &unit); err != nil {
		t.Fatal(err)
	}
	unit.Active = false
	stub.state["unit:ALMOX"], _ = json.Marshal(unit)
	_, err = c.GetMedication(ctx, medicationID)
	assertCode(t, err, "MEDLOG_FORBIDDEN")
}

// TestContractMetadataBuildsWithCatalogMethods confere a geração de metadados com os métodos de catálogo.
func TestContractMetadataBuildsWithCatalogMethods(t *testing.T) {
	if _, err := contractapi.NewChaincode(&Contract{}); err != nil {
		t.Fatal(err)
	}
}
