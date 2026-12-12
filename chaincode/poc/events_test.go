package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// Os testes usam o cenário de referência com
// dados sintéticos. Assinatura, endosso, MVCC, coleções e índices reais
// dependem da verificação em rede.

const (
	supplierA = "11222333000144"
	supplierB = "44555666000177"
	cpf1      = "SYNTHETIC-CPF-0001"
	cpf2      = "SYNTHETIC-CPF-0002"
)

var profiles = map[string]struct {
	msp, id, location string
	caps              []string
}{
	"admin":   {"Org1MSP", "almox-admin", "ALMOX", []string{"canManageCatalog", "canAudit"}},
	"finance": {"Org1MSP", "almox-finance", "ALMOX", []string{"canPurchase", "canApprove", "canFinanceRead"}},
	"stock":   {"Org1MSP", "almox-stock", "ALMOX", []string{"canStock"}},
	"ubsA":    {"Org2MSP", "ubs-a", "UBS-A", []string{"canStock", "canDispense"}},
	"ubsB":    {"Org2MSP", "ubs-b", "UBS-B", []string{"canStock", "canDispense"}},
	"reader":  {"Org2MSP", "network-reader", "UBS-A", []string{"canAudit"}},
}

type eventFixture struct {
	t    *testing.T
	ctx  *contractapi.TransactionContext
	stub *eventStub
	id   *catalogIdentity
	c    *Contract
	n    int
	ops  map[string]string // eventoId -> opID usado
	txs  map[string]string // eventoId -> transação
}

// newEventFixture prepara o cenário de eventos com ledger simulado.
func newEventFixture(t *testing.T) *eventFixture {
	t.Helper()
	ctx, base, identity := testCatalogContext()
	stub := newEventStub(base)
	ctx.SetStub(stub)
	f := &eventFixture{t: t, ctx: ctx, stub: stub, id: identity, c: &Contract{}, ops: map[string]string{}, txs: map[string]string{}}
	f.as("admin")
	f.catalog("RegisterUnit", "ALMOX", initialUnit)
	f.catalog("RegisterUnit", "UBS-A", `{"name":"UBS A","type":"UBS","mspId":"Org2MSP"}`)
	f.catalog("RegisterUnit", "UBS-B", `{"name":"UBS B","type":"UBS","mspId":"Org2MSP"}`)
	f.catalog("RegisterMedication", medicationID, medicationJSON)
	return f
}

// nextOp gera a próxima chave de operação do teste.
func (f *eventFixture) nextOp() string {
	f.n++
	return fmt.Sprintf("%032x", f.n)
}

// catalog prepara os cadastros usados pelos eventos.
func (f *eventFixture) catalog(method, id, payload string) {
	f.t.Helper()
	op := f.nextOp()
	catalogArgs(f.stub.catalogStub, method, op, id, payload)
	var err error
	if method == "RegisterUnit" {
		_, err = f.c.RegisterUnit(f.ctx, op, id, payload)
	} else {
		_, err = f.c.RegisterMedication(f.ctx, op, id, payload)
	}
	if err != nil {
		f.t.Fatal(err)
	}
	f.stub.commit()
}

// as troca a identidade do participante simulado.
func (f *eventFixture) as(name string) {
	p := profiles[name]
	f.id.msp, f.id.id = p.msp, p.id
	f.id.attrs = map[string]string{"medlog.active": "true", "medlog.participant": "true", "medlog.location": p.location}
	for _, c := range p.caps {
		f.id.attrs["medlog."+c] = "true"
	}
}

// send executa RecordEvent com bytes já preparados e confirma ou descarta as escritas.
func (f *eventFixture) send(op, envelope string, nucleo, payload []byte, payloadHash, nucleoHash string) (string, error) {
	f.stub.now = f.stub.now.Add(time.Minute)
	f.stub.txID = fmt.Sprintf("tx-%03d", f.n)
	f.stub.transient = map[string][]byte{"nucleo": nucleo, "payload": payload}
	f.stub.args = [][]byte{[]byte("RecordEvent"), []byte(op), []byte(envelope), []byte(payloadHash), []byte(nucleoHash)}
	tx, err := f.c.RecordEvent(f.ctx, op, envelope, payloadHash, nucleoHash)
	if err == nil {
		f.stub.commit()
	} else {
		f.stub.rollback()
	}
	return tx, err
}

// envelope monta o envelope do evento de teste.
func (f *eventFixture) envelope(id, tipo, unidade string, refs ...string) map[string]any {
	if refs == nil {
		refs = []string{}
	}
	when := f.stub.now.Add(time.Minute).In(time.FixedZone("BRT", -3*3600)).Format(time.RFC3339)
	return map[string]any{"eventoId": id, "tipo": tipo, "versao": 1, "sistemaOrigem": "compras", "dataEvento": when, "unidade": unidade, "referencias": refs, "responsavelDeclarado": "maria.compras"}
}

// mustJSON serializa o valor ou interrompe o teste.
func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

// recordWith envia um evento com o opID dado (Go ordena chaves de mapas, o que
// coincide com o JCS para as chaves ASCII e inteiros usados aqui).
func (f *eventFixture) recordWith(op string, env map[string]any, nucleo, payload any) (string, error) {
	nb, pb := mustJSON(nucleo), mustJSON(payload)
	tx, err := f.send(op, string(mustJSON(env)), nb, pb, sha256Hex(pb), sha256Hex(nb))
	if err == nil {
		f.ops[env["eventoId"].(string)] = op
		f.txs[env["eventoId"].(string)] = tx
	}
	return tx, err
}

// record submete o evento ao contrato simulado.
func (f *eventFixture) record(id, tipo, unidade string, refs []string, nucleo any) error {
	return f.recordPayload(id, tipo, unidade, refs, nucleo, map[string]any{"origem": "teste", "id": id})
}

// recordPayload submete o evento com o conteúdo de origem informado.
func (f *eventFixture) recordPayload(id, tipo, unidade string, refs []string, nucleo, payload any) error {
	_, err := f.recordWith(f.nextOp(), f.envelope(id, tipo, unidade, refs...), nucleo, payload)
	return err
}

// must interrompe o teste se o registro falhar.
func (f *eventFixture) must(id, tipo, unidade string, refs []string, nucleo any) {
	f.t.Helper()
	if err := f.record(id, tipo, unidade, refs, nucleo); err != nil {
		f.t.Fatalf("%s: %v", id, err)
	}
}

// query executa uma consulta de teste ao contrato.
func (f *eventFixture) query(result string, err error) map[string]any {
	f.t.Helper()
	if err != nil {
		f.t.Fatal(err)
	}
	var out map[string]any
	if err = json.Unmarshal([]byte(result), &out); err != nil {
		f.t.Fatal(err)
	}
	return out
}

// items monta os itens do cenário de compra.
func items(n ...any) map[string]any { return map[string]any{"itens": n} }

// stockLine monta uma linha de estoque para o teste.
func stockLine(q int) map[string]any {
	return map[string]any{"medicamentoId": medicationID, "quantidade": q}
}

// purchaseChain simula a compra até o recebimento.
func (f *eventFixture) purchaseChain() {
	f.t.Helper()
	f.as("finance")
	f.must("compras-req-0001", tipoRequisicao, "ALMOX", nil, items(map[string]any{"medicamentoId": medicationID, "quantidade": 1000}))
	f.must("compras-proc-0001", tipoProcesso, "ALMOX", []string{"compras-req-0001"}, map[string]any{"numeroProcesso": "2026/0012", "modalidade": "PREGAO", "itens": []any{
		map[string]any{"medicamentoId": medicationID, "quantidade": 600, "fornecedor": supplierA, "precoUnitarioCentavos": 12},
		map[string]any{"medicamentoId": medicationID, "quantidade": 400, "fornecedor": supplierB, "precoUnitarioCentavos": 11},
	}})
	f.must("compras-emp-a", tipoEmpenho, "ALMOX", []string{"compras-proc-0001"}, map[string]any{"numeroEmpenho": "2026NE000123", "fornecedor": supplierA, "itens": []any{map[string]any{"medicamentoId": medicationID, "quantidade": 600, "precoUnitarioCentavos": 12}}})
	f.must("compras-emp-b", tipoEmpenho, "ALMOX", []string{"compras-proc-0001"}, map[string]any{"numeroEmpenho": "2026NE000124", "fornecedor": supplierB, "itens": []any{map[string]any{"medicamentoId": medicationID, "quantidade": 400, "precoUnitarioCentavos": 11}}})
	f.must("almox-rec-a1", tipoRecebimento, "ALMOX", []string{"compras-emp-a"}, receipt("L-A1", "2027-06-30", 10, 30))
	f.must("almox-rec-a2", tipoRecebimento, "ALMOX", []string{"compras-emp-a"}, receipt("L-A2", "2027-03-31", 10, 30))
	f.must("almox-rec-b1", tipoRecebimento, "ALMOX", []string{"compras-emp-b"}, receipt("L-B1", "2027-09-30", 20, 20))
	err := f.record("almox-rec-a3", tipoRecebimento, "ALMOX", []string{"compras-emp-a"}, receipt("L-A3", "2027-06-30", 1, 1))
	assertCode(f.t, err, "MEDLOG_BALANCE_EXCEEDED")
}

// receipt registra um recebimento no cenário.
func receipt(lot, expiry string, boxes, perBox int) map[string]any {
	return map[string]any{"medicamentoId": medicationID, "lote": lot, "fabricante": "Laboratório Sintético", "validade": expiry, "quantidadeEmbalagens": boxes, "unidadesPorEmbalagem": perBox, "quantidade": boxes * perBox}
}

// stockChain simula as movimentações de estoque e devolve o instante entre a confirmação e
// a primeira dispensação.
func (f *eventFixture) stockChain() string {
	f.t.Helper()
	f.as("stock")
	f.must("almox-env-0001", tipoEnvio, "ALMOX", nil, map[string]any{"destino": "UBS-A", "itens": []any{stockLine(500)}})
	f.as("ubsA")
	f.must("ubs-a-conf-0001", tipoConfirmacao, "UBS-A", []string{"almox-env-0001"}, map[string]any{})
	between := f.stub.now.Add(30 * time.Second).Format(time.RFC3339)
	f.must("ubs-a-disp-0001", tipoDispensacao, "UBS-A", nil, map[string]any{"cpf": cpf1, "itens": []any{stockLine(15)}})
	if err := f.recordPayload("ubs-a-disp-0002", tipoDispensacao, "UBS-A", nil, map[string]any{"cpf": cpf2, "itens": []any{stockLine(10)}}, map[string]any{"posologia": "8/8h"}); err != nil {
		f.t.Fatal(err)
	}
	f.must("ubs-a-perda-0001", tipoPerda, "UBS-A", nil, map[string]any{"motivo": "AVARIA", "itens": []any{stockLine(5)}})
	f.must("ubs-a-corr-0001", tipoCorrecao, "UBS-A", []string{"ubs-a-disp-0002"}, map[string]any{"motivo": "posologia digitada errada", "alteracoes": map[string]any{"payload.posologia": map[string]any{"de": "8/8h", "para": "6/6h"}}})
	return between
}

// publicItems prepara os itens públicos do cenário.
func publicItems(t *testing.T, f *eventFixture, id string) []PublicItem {
	t.Helper()
	var rec EventRecord
	if err := json.Unmarshal(f.stub.state["event:"+id], &rec); err != nil {
		t.Fatal(err)
	}
	return rec.NucleoPublico.Itens
}

// TestEventReferenceScenario exercita a sequência de eventos de referência.
func TestEventReferenceScenario(t *testing.T) {
	f := newEventFixture(t)
	f.purchaseChain()
	between := f.stockChain()

	// FEFO: L-A2 (vence em março) antes de L-A1; L-B1 permanece no almox.
	sent := publicItems(t, f, "almox-env-0001")
	if len(sent) != 2 || sent[0].RecebimentoID != "almox-rec-a2" || sent[0].Quantidade != 300 || sent[1].RecebimentoID != "almox-rec-a1" || sent[1].Quantidade != 200 || sent[0].Lote != "L-A2" {
		t.Fatalf("FEFO incorreto: %+v", sent)
	}
	if d := publicItems(t, f, "ubs-a-disp-0001"); len(d) != 1 || d[0].RecebimentoID != "almox-rec-a2" || d[0].Quantidade != 15 {
		t.Fatalf("dispensação sem FEFO: %+v", d)
	}
	// O estado público nunca recebe CPF, preço, fornecedor nem número do empenho.
	for key, value := range f.stub.state {
		for _, secret := range []string{cpf1, cpf2, supplierA, "2026NE000123", "precoUnitario", "6/6h"} {
			if strings.Contains(string(value), secret) {
				t.Fatalf("estado público %s expôs %s", key, secret)
			}
		}
	}
	var purchase EventRecord
	_ = json.Unmarshal(f.stub.state["event:compras-emp-a"], &purchase)
	if purchase.Colecao != colFinance || string(mustJSON(purchase.NucleoPublico)) != "{}" || purchase.Author.ID != "almox-finance" || purchase.RecordedAt == "" {
		t.Fatalf("registro público de compra incorreto: %+v", purchase)
	}
	var corr EventRecord
	_ = json.Unmarshal(f.stub.state["event:ubs-a-corr-0001"], &corr)
	if corr.Colecao != colEvents || len(corr.NucleoPublico.Campos) != 1 || corr.NucleoPublico.Campos[0] != "payload.posologia" {
		t.Fatalf("correção incorreta: %+v", corr)
	}
	if f.stub.private[colPatients]["event:ubs-a-disp-0001"] == nil || f.stub.private[colEvents]["event:almox-env-0001"] == nil || f.stub.private[colFinance]["event:almox-rec-a1"] == nil {
		t.Fatal("registro privado fora da coleção esperada")
	}

	// Estoque físico (estrutura antiga) coincide com a posição reconstruída.
	inv := f.query(f.c.GetInventory(f.ctx, "UBS-A"))
	total := 0.0
	for _, item := range inv["items"].([]any) {
		total += item.(map[string]any)["quantity"].(float64)
	}
	if total != 470 {
		t.Fatalf("estoque UBS-A esperado 470: %v", inv)
	}
	before := f.query(f.c.GetPositionAt(f.ctx, "UBS-A", between))
	after := f.query(f.c.GetPositionAt(f.ctx, "UBS-A", f.stub.now.Format(time.RFC3339)))
	assertPosition(t, before, map[string]float64{"almox-rec-a2": 300, "almox-rec-a1": 200})
	assertPosition(t, after, map[string]float64{"almox-rec-a2": 270, "almox-rec-a1": 200})
	almox := f.query(f.c.GetPositionAt(f.ctx, "ALMOX", f.stub.now.Format(time.RFC3339)))
	assertPosition(t, almox, map[string]float64{"almox-rec-a1": 100, "almox-rec-b1": 400})
	if first := after["itens"].([]any)[0].(map[string]any); first["validade"] != "2027-03-31" || first["lote"] != "L-A2" {
		t.Fatalf("posição sem validade/lote: %v", first)
	}

	// Saldo do processo.
	f.as("finance")
	balance := f.query(f.c.GetPurchaseBalance(f.ctx, "compras-proc-0001"))
	lines := balance["itens"].([]any)
	if len(lines) != 2 || len(balance["empenhos"].([]any)) != 2 || len(balance["recebimentos"].([]any)) != 3 {
		t.Fatalf("saldo incompleto: %v", balance)
	}
	for _, raw := range lines {
		l := raw.(map[string]any)
		if l["requisitado"] != 1000.0 || l["noProcesso"] != l["empenhado"] || l["empenhado"] != l["recebido"] || l["pendente"] != 0.0 || l["aEmpenhar"] != 0.0 {
			t.Fatalf("linha de saldo incorreta: %v", l)
		}
	}
	// Custo pela estrutura antiga: 15 comprimidos do empenho A a 12 centavos.
	cost := f.query(f.c.GetDispenseCost(f.ctx, derivedID("ubs-a-disp-0001")))
	if cost["costCents"] != 180.0 {
		t.Fatalf("custo esperado 180: %v", cost)
	}
	ev := f.query(f.c.GetEvent(f.ctx, "compras-emp-a"))
	if priv, ok := ev["privado"].(map[string]any); !ok || !strings.Contains(string(mustJSON(priv["nucleo"])), "2026NE000123") {
		t.Fatalf("parte privada do empenho ausente para canFinanceRead: %v", ev)
	}

	// Histórico do paciente por evento e pelo método anterior.
	f.as("ubsB")
	history := f.query(f.c.GetPatientDispensations(f.ctx, cpf1))
	rows := history["dispensacoes"].([]any)
	if history["cpf"] != cpf1 || len(rows) != 1 || rows[0].(map[string]any)["eventoId"] != "ubs-a-disp-0001" || rows[0].(map[string]any)["unidade"] != "UBS-A" {
		t.Fatalf("histórico do paciente incorreto: %v", history)
	}
	f.stub.transient = map[string][]byte{"query": []byte(`{"cpf":"` + cpf1 + `"}`)}
	legacy, err := f.c.GetPatientHistory(f.ctx)
	if err != nil || !strings.Contains(legacy, derivedID("ubs-a-disp-0001")) || !strings.Contains(legacy, `"quantity":15`) {
		t.Fatalf("GetPatientHistory anterior não vê a dispensação do evento: %s %v", legacy, err)
	}
	disp := f.query(f.c.GetEvent(f.ctx, "ubs-a-disp-0001"))
	if priv := disp["privado"].(map[string]any); !strings.Contains(string(mustJSON(priv["nucleo"])), cpf1) {
		t.Fatalf("parte privada da dispensação ausente: %v", disp)
	}

	// Consulta por medicamento e intervalo: os oito eventos de estoque, em ordem.
	from := time.Date(2026, 9, 14, 0, 0, 0, 0, time.UTC).Format(time.RFC3339)
	page := f.query(f.c.QueryEvents(f.ctx, `{"medicamentoId":"`+medicationID+`","de":"`+from+`","ate":"`+f.stub.now.Add(time.Hour).Format(time.RFC3339)+`"}`, 100, ""))
	got := []string{}
	for _, item := range page["items"].([]any) {
		got = append(got, item.(map[string]any)["eventoId"].(string))
	}
	want := "almox-rec-a1 almox-rec-a2 almox-rec-b1 almox-env-0001 ubs-a-conf-0001 ubs-a-disp-0001 ubs-a-disp-0002 ubs-a-perda-0001"
	if strings.Join(got, " ") != want || page["bookmark"] != "" {
		t.Fatalf("consulta por medicamento:\n got %v\nwant %s", got, want)
	}
	// Paginação com bookmark do dublê.
	page = f.query(f.c.QueryEvents(f.ctx, `{"unidade":"UBS-A","tipo":"DISPENSACAO"}`, 1, ""))
	if len(page["items"].([]any)) != 1 || page["bookmark"] == "" {
		t.Fatalf("primeira página: %v", page)
	}
	page = f.query(f.c.QueryEvents(f.ctx, `{"unidade":"UBS-A","tipo":"DISPENSACAO"}`, 1, page["bookmark"].(string)))
	if page["items"].([]any)[0].(map[string]any)["eventoId"] != "ubs-a-disp-0002" {
		t.Fatalf("segunda página: %v", page)
	}
	page = f.query(f.c.QueryEvents(f.ctx, `{"referencia":"ubs-a-disp-0002"}`, 10, ""))
	if len(page["items"].([]any)) != 1 || page["items"].([]any)[0].(map[string]any)["tipo"] != tipoCorrecao {
		t.Fatalf("consulta por referência: %v", page)
	}
}

// assertPosition compara a posição de estoque com o saldo esperado.
func assertPosition(t *testing.T, position map[string]any, want map[string]float64) {
	t.Helper()
	got := map[string]float64{}
	for _, raw := range position["itens"].([]any) {
		item := raw.(map[string]any)
		got[item["recebimentoId"].(string)] = item["quantidade"].(float64)
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("posição: got %v want %v", got, want)
	}
}

// TestEventTraceFromReceiptToDispensation confere o rastreio entre entrada e dispensação.
func TestEventTraceFromReceiptToDispensation(t *testing.T) {
	f := newEventFixture(t)
	f.purchaseChain()
	f.stockChain()
	f.as("ubsA")
	trace := f.query(f.c.TraceEvent(f.ctx, "almox-rec-a2"))
	ancestors := trace["ancestrais"].([]any)
	if len(ancestors) != 3 {
		t.Fatalf("ancestrais: %v", ancestors)
	}
	for _, raw := range ancestors {
		node := raw.(map[string]any)
		if node["oculto"] != true || node["payloadHash"] != nil || node["unidade"] != nil {
			t.Fatalf("evento de compra visível para Org2: %v", node)
		}
	}
	links := map[string]string{}
	for _, raw := range trace["descendentes"].([]any) {
		node := raw.(map[string]any)
		links[node["eventoId"].(string)] = node["ligadoA"].(string)
	}
	want := map[string]string{
		"almox-env-0001": "almox-rec-a2", "ubs-a-conf-0001": "almox-env-0001",
		"ubs-a-disp-0001": "ubs-a-conf-0001", "ubs-a-disp-0002": "ubs-a-conf-0001",
		"ubs-a-perda-0001": "ubs-a-conf-0001", "ubs-a-corr-0001": "ubs-a-disp-0002",
	}
	if fmt.Sprint(links) != fmt.Sprint(want) || trace["truncado"] != false {
		t.Fatalf("descendentes:\n got %v\nwant %v", links, want)
	}
	f.as("finance")
	trace = f.query(f.c.TraceEvent(f.ctx, "almox-rec-a1"))
	ids := []string{}
	for _, raw := range trace["ancestrais"].([]any) {
		node := raw.(map[string]any)
		if node["oculto"] != nil {
			t.Fatal("ancestral oculto para canPurchase")
		}
		ids = append(ids, node["eventoId"].(string))
	}
	if strings.Join(ids, " ") != "compras-emp-a compras-proc-0001 compras-req-0001" {
		t.Fatalf("ancestrais visíveis: %v", ids)
	}
	// Legado: GetTrace segue a mesma procedência pelas estruturas reutilizadas.
	legacy, err := f.c.GetTrace(f.ctx, derivedID("ubs-a-disp-0001"))
	if err != nil || !strings.Contains(legacy, derivedID("almox-env-0001")) {
		t.Fatalf("GetTrace: %s %v", legacy, err)
	}
}

// TestEventPurchaseVisibilityForOrg2 testa a visibilidade das compras para a segunda organização.
func TestEventPurchaseVisibilityForOrg2(t *testing.T) {
	f := newEventFixture(t)
	f.purchaseChain()
	for _, name := range []string{"ubsA", "reader"} {
		f.as(name)
		page := f.query(f.c.QueryEvents(f.ctx, "", 100, ""))
		got := []string{}
		for _, item := range page["items"].([]any) {
			got = append(got, item.(map[string]any)["tipo"].(string))
		}
		if strings.Join(got, " ") != "RECEBIMENTO RECEBIMENTO RECEBIMENTO" {
			t.Fatalf("%s vê eventos de compra: %v", name, got)
		}
		_, err := f.c.GetEvent(f.ctx, "compras-proc-0001")
		assertCode(t, err, "MEDLOG_FORBIDDEN")
		_, err = f.c.QueryEvents(f.ctx, `{"tipo":"EMPENHO"}`, 10, "")
		assertCode(t, err, "MEDLOG_FORBIDDEN")
		_, err = f.c.GetPurchaseBalance(f.ctx, "compras-proc-0001")
		assertCode(t, err, "MEDLOG_FORBIDDEN")
		_, err = f.c.TraceEvent(f.ctx, "compras-emp-a")
		assertCode(t, err, "MEDLOG_FORBIDDEN")
		rec := f.query(f.c.GetEvent(f.ctx, "almox-rec-a1"))
		if rec["privado"] != nil || rec["nucleoPublico"].(map[string]any)["itens"] == nil {
			t.Fatalf("recebimento para Org2 deve ser público sem parte privada: %v", rec)
		}
	}
	// Org1 sem capacidade de compra também não lê a parte privada financeira.
	f.as("stock")
	rec := f.query(f.c.GetEvent(f.ctx, "almox-rec-a1"))
	if rec["privado"] != nil {
		t.Fatal("canStock leu financeAlmox")
	}
	f.as("finance")
	page := f.query(f.c.QueryEvents(f.ctx, `{"tipo":"EMPENHO"}`, 10, ""))
	if len(page["items"].([]any)) != 2 {
		t.Fatalf("finance deve ver empenhos: %v", page)
	}
}

// TestEventValidationAndAuthorization verifica recusas por dados ou permissões inválidos.
func TestEventValidationAndAuthorization(t *testing.T) {
	f := newEventFixture(t)
	f.purchaseChain()
	f.stockChain()
	f.as("ubsA")
	disp := map[string]any{"cpf": cpf1, "itens": []any{stockLine(1)}}

	// Hash divergente e transient incompleto.
	nb, pb := mustJSON(disp), mustJSON(map[string]any{})
	env := string(mustJSON(f.envelope("ubs-a-disp-h", tipoDispensacao, "UBS-A")))
	_, err := f.send(f.nextOp(), env, nb, pb, sha256Hex([]byte(`{"x":1}`)), sha256Hex(nb))
	assertCode(t, err, "MEDLOG_VALIDATION")
	_, err = f.send(f.nextOp(), env, nb, pb, sha256Hex(pb), strings.Repeat("A", 64))
	assertCode(t, err, "MEDLOG_VALIDATION")
	_, err = f.send(f.nextOp(), env, nb, []byte(`[]`), sha256Hex([]byte(`[]`)), sha256Hex(nb))
	assertCode(t, err, "MEDLOG_VALIDATION")
	dup := []byte(`{"cpf":"` + cpf1 + `","cpf":"` + cpf2 + `","itens":[]}`)
	_, err = f.send(f.nextOp(), env, dup, pb, sha256Hex(pb), sha256Hex(dup))
	assertCode(t, err, "MEDLOG_VALIDATION")

	// Envelope estrito.
	for name, change := range map[string]func(map[string]any){
		"campo desconhecido": func(e map[string]any) { e["autor"] = "x" },
		"caixa diferente":    func(e map[string]any) { e["EventoId"] = e["eventoId"]; delete(e, "eventoId") },
		"sem fuso":           func(e map[string]any) { e["dataEvento"] = "2026-09-14T09:10:00" },
		"futuro":             func(e map[string]any) { e["dataEvento"] = "2026-09-15T09:10:00-03:00" },
		"versão":             func(e map[string]any) { e["versao"] = 2 },
		"tipo":               func(e map[string]any) { e["tipo"] = "VENDA" },
		"eventoId":           func(e map[string]any) { e["eventoId"] = "X" },
		"ref repetida":       func(e map[string]any) { e["referencias"] = []string{"almox-env-0001", "almox-env-0001"} },
	} {
		e := f.envelope("ubs-a-disp-v", tipoDispensacao, "UBS-A")
		change(e)
		if _, err = f.recordWith(f.nextOp(), e, disp, map[string]any{}); err == nil || !strings.HasPrefix(err.Error(), "MEDLOG_VALIDATION:") {
			t.Fatalf("%s: %v", name, err)
		}
	}

	// CPF não sintético; unidade diferente da assinada; autor sem capacidade.
	err = f.record("ubs-a-disp-cpf", tipoDispensacao, "UBS-A", nil, map[string]any{"cpf": "123.456.789-00", "itens": []any{stockLine(1)}})
	assertCode(t, err, "MEDLOG_VALIDATION")
	err = f.record("ubs-a-disp-b", tipoDispensacao, "UBS-B", nil, disp)
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	err = f.record("ubs-a-req", tipoRequisicao, "UBS-A", nil, items(map[string]any{"medicamentoId": medicationID, "quantidade": 1}))
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	f.as("stock")
	err = f.record("almox-req-x", tipoRequisicao, "ALMOX", nil, items(map[string]any{"medicamentoId": medicationID, "quantidade": 1}))
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	f.as("finance")
	err = f.record("almox-env-x", tipoEnvio, "ALMOX", nil, map[string]any{"destino": "UBS-A", "itens": []any{stockLine(1)}})
	assertCode(t, err, "MEDLOG_FORBIDDEN")

	// Correção: só o autor ou canAudit; compra exige Org1.
	f.as("ubsB")
	err = f.record("ubs-b-corr", tipoCorrecao, "UBS-B", []string{"ubs-a-disp-0001"}, map[string]any{"motivo": "x", "alteracoes": map[string]any{"a": map[string]any{"de": 1, "para": 2}}})
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	f.as("reader")
	if err = f.record("reader-corr", tipoCorrecao, "UBS-A", []string{"ubs-a-disp-0001"}, map[string]any{"motivo": "auditoria", "alteracoes": map[string]any{"itens": map[string]any{"de": nil, "para": []int{1}}}}); err != nil {
		t.Fatal(err)
	}
	err = f.record("reader-corr-2", tipoCorrecao, "UBS-A", []string{"compras-emp-a"}, map[string]any{"motivo": "auditoria", "alteracoes": map[string]any{"preco": map[string]any{"de": 12, "para": 13}}})
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	// canAudit da Org1 sem acesso às compras não grava em financeAlmox um registro
	// que não conseguiria ler (a API ficaria sem conferir o próprio recibo).
	f.as("admin")
	for _, target := range []string{"compras-emp-a", "almox-rec-a1"} {
		err = f.record("admin-corr-"+target, tipoCorrecao, "ALMOX", []string{target}, map[string]any{"motivo": "auditoria", "alteracoes": map[string]any{"preco": map[string]any{"de": 12, "para": 13}}})
		assertCode(t, err, "MEDLOG_FORBIDDEN")
	}
	f.as("finance")
	if err = f.record("finance-corr", tipoCorrecao, "ALMOX", []string{"compras-emp-a"}, map[string]any{"motivo": "auditoria", "alteracoes": map[string]any{"preco": map[string]any{"de": 12, "para": 13}}}); err != nil {
		t.Fatal(err)
	}
	var corr EventRecord
	_ = json.Unmarshal(f.stub.state["event:finance-corr"], &corr)
	if corr.Colecao != colFinance || f.stub.private[colFinance]["event:finance-corr"] == nil {
		t.Fatalf("correção de compra fora de financeAlmox: %+v", corr)
	}
	if _, err = f.c.GetEvent(f.ctx, "finance-corr"); err != nil {
		t.Fatalf("autor da correção deve conseguir lê-la: %v", err)
	}

	// Referências: tipo errado, inexistente, cardinalidade.
	f.as("finance")
	commit := map[string]any{"numeroEmpenho": "X", "fornecedor": supplierA, "itens": []any{map[string]any{"medicamentoId": medicationID, "quantidade": 1, "precoUnitarioCentavos": 12}}}
	assertCode(t, f.record("emp-ref-tipo", tipoEmpenho, "ALMOX", []string{"compras-req-0001"}, commit), "MEDLOG_REFERENCE_INVALID")
	assertCode(t, f.record("emp-ref-ausente", tipoEmpenho, "ALMOX", []string{"nao-existe"}, commit), "MEDLOG_REFERENCE_INVALID")
	assertCode(t, f.record("emp-ref-zero", tipoEmpenho, "ALMOX", nil, commit), "MEDLOG_REFERENCE_INVALID")
	assertCode(t, f.record("req-ref", tipoRequisicao, "ALMOX", []string{"compras-req-0001"}, items(map[string]any{"medicamentoId": medicationID, "quantidade": 1})), "MEDLOG_REFERENCE_INVALID")
	// Saldo: empenho acima do processo; preço diferente do processo.
	assertCode(t, f.record("emp-saldo", tipoEmpenho, "ALMOX", []string{"compras-proc-0001"}, commit), "MEDLOG_BALANCE_EXCEEDED")
	commit["itens"] = []any{map[string]any{"medicamentoId": medicationID, "quantidade": 1, "precoUnitarioCentavos": 13}}
	assertCode(t, f.record("emp-preco", tipoEmpenho, "ALMOX", []string{"compras-proc-0001"}, commit), "MEDLOG_REFERENCE_INVALID")
	// Conversão embalagem × unidades.
	bad := receipt("L-X", "2027-01-01", 2, 3)
	bad["quantidade"] = 5
	assertCode(t, f.record("rec-conv", tipoRecebimento, "ALMOX", []string{"compras-emp-b"}, bad), "MEDLOG_VALIDATION")
	// Processo acima do requisitado.
	f.must("req-2", tipoRequisicao, "ALMOX", nil, items(map[string]any{"medicamentoId": medicationID, "quantidade": 10}))
	assertCode(t, f.record("proc-2", tipoProcesso, "ALMOX", []string{"req-2"}, map[string]any{"numeroProcesso": "P2", "modalidade": "DISPENSA", "itens": []any{map[string]any{"medicamentoId": medicationID, "quantidade": 11, "fornecedor": supplierA, "precoUnitarioCentavos": 1}}}), "MEDLOG_BALANCE_EXCEEDED")

	// Saldo insuficiente e confirmação repetida.
	f.as("ubsA")
	assertCode(t, f.record("ubs-a-disp-big", tipoDispensacao, "UBS-A", nil, map[string]any{"cpf": cpf1, "itens": []any{stockLine(471)}}), "MEDLOG_INSUFFICIENT_STOCK")
	assertCode(t, f.record("ubs-a-disp-lote", tipoDispensacao, "UBS-A", nil, map[string]any{"cpf": cpf1, "itens": []any{map[string]any{"medicamentoId": medicationID, "lote": "L-B1", "quantidade": 1}}}), "MEDLOG_INSUFFICIENT_STOCK")
	assertCode(t, f.record("ubs-a-conf-2", tipoConfirmacao, "UBS-A", []string{"almox-env-0001"}, map[string]any{}), "MEDLOG_REFERENCE_INVALID")
	// Filtro de consulta: campos desconhecidos/tipos inválidos não viram seletor.
	for _, filter := range []string{`{"selector":{}}`, `{"tipo":{"$gt":""}}`, `{"lote":"a","lote":"b"}`, `{"de":"2026-09-14"}`, `[]`} {
		_, err = f.c.QueryEvents(f.ctx, filter, 10, "")
		assertCode(t, err, "MEDLOG_VALIDATION")
	}
	if f.stub.pendingWrites() != 0 {
		t.Fatal("transação recusada deixou escritas pendentes")
	}
}

// TestEventQueryValuesAreNotSelectors confere que valores de filtro não viram operadores de consulta.
func TestEventQueryValuesAreNotSelectors(t *testing.T) {
	f := newEventFixture(t)
	f.as("ubsA")
	lot := `"},"$or":[{}],"x":{"`
	page := f.query(f.c.QueryEvents(f.ctx, string(mustJSON(map[string]string{"lote": lot})), 10, ""))
	if len(page["items"].([]any)) != 0 {
		t.Fatal("injeção retornou eventos")
	}
	var q struct {
		Selector map[string]any `json:"selector"`
	}
	if err := json.Unmarshal([]byte(f.stub.queries[len(f.stub.queries)-1]), &q); err != nil {
		t.Fatal(err)
	}
	match := q.Selector["nucleoPublico.itens"].(map[string]any)["$elemMatch"].(map[string]any)
	if match["lote"] != lot || q.Selector["docType"] != "event" || q.Selector["$and"] == nil {
		t.Fatalf("seletor alterado pelo filtro: %v", q.Selector)
	}
}

// TestEventIdempotency verifica repetições idênticas e conflitantes.
func TestEventIdempotency(t *testing.T) {
	f := newEventFixture(t)
	f.as("finance")
	env := f.envelope("compras-req-0001", tipoRequisicao, "ALMOX")
	nucleo := items(map[string]any{"medicamentoId": medicationID, "quantidade": 1000})
	op := f.nextOp()
	tx, err := f.recordWith(op, env, nucleo, map[string]any{"a": 1})
	if err != nil {
		t.Fatal(err)
	}
	f.stub.writes = 0
	replay, err := f.recordWith(op, env, nucleo, map[string]any{"a": 1})
	if err != nil || replay != tx || f.stub.writes != 0 {
		t.Fatalf("replay %s/%s %v writes=%d", replay, tx, err, f.stub.writes)
	}
	_, err = f.recordWith(op, env, nucleo, map[string]any{"a": 2})
	assertCode(t, err, "MEDLOG_IDEMPOTENCY_CONFLICT")
	_, err = f.recordWith(f.nextOp(), env, nucleo, map[string]any{"a": 1})
	assertCode(t, err, "MEDLOG_ALREADY_EXISTS")
	// Autor sem canPurchase é recusado antes de consultar a idempotência.
	f.as("admin")
	_, err = f.recordWith(op, env, nucleo, map[string]any{"a": 1})
	assertCode(t, err, "MEDLOG_FORBIDDEN")
	f.as("finance")
	receiptJSON, err := f.c.GetOperation(f.ctx, op)
	if err != nil || !strings.Contains(receiptJSON, `"resourceType":"event"`) || !strings.Contains(receiptJSON, `"resourceId":"compras-req-0001"`) || !strings.Contains(receiptJSON, `"method":"RecordEvent"`) {
		t.Fatalf("recibo: %s %v", receiptJSON, err)
	}
}

// TestEventExpiredLossUsesExpiredStock confere a baixa de estoque vencido por perda de validade.
func TestEventExpiredLossUsesExpiredStock(t *testing.T) {
	f := newEventFixture(t)
	f.purchaseChain()
	// Simula a passagem do tempo até depois da validade de L-A2.
	f.stub.now = time.Date(2027, 4, 2, 12, 0, 0, 0, time.UTC)
	f.as("stock")
	err := f.record("almox-env-l-a2", tipoEnvio, "ALMOX", nil, map[string]any{"destino": "UBS-A", "itens": []any{map[string]any{"medicamentoId": medicationID, "lote": "L-A2", "quantidade": 1}}})
	assertCode(t, err, "MEDLOG_INSUFFICIENT_STOCK")
	assertCode(t, f.record("almox-perda-x", tipoPerda, "ALMOX", nil, map[string]any{"motivo": "AVARIA", "itens": []any{map[string]any{"medicamentoId": medicationID, "recebimentoId": "almox-rec-a2", "quantidade": 300}}}), "MEDLOG_INSUFFICIENT_STOCK")
	f.must("almox-perda-venc", tipoPerda, "ALMOX", nil, map[string]any{"motivo": "VENCIMENTO", "itens": []any{map[string]any{"medicamentoId": medicationID, "recebimentoId": "almox-rec-a2", "quantidade": 300}}})
	if got := publicItems(t, f, "almox-perda-venc"); len(got) != 1 || got[0].Quantidade != 300 {
		t.Fatalf("perda por vencimento: %+v", got)
	}
}

// TestLegacyLogisticsMethodsStillWork confere as movimentações feitas pelos métodos originais do contrato.
func TestLegacyLogisticsMethodsStillWork(t *testing.T) {
	f := newEventFixture(t)
	c := &Contract{}
	entry, move, disp := strings.Repeat("e", 32), strings.Repeat("d", 32), strings.Repeat("c", 32)
	call := func(name string, args []string, transient map[string][]byte, fn func() (string, error)) {
		t.Helper()
		f.stub.args = [][]byte{[]byte(name)}
		for _, a := range args {
			f.stub.args = append(f.stub.args, []byte(a))
		}
		f.stub.transient = transient
		f.stub.txID = "tx-" + name
		if _, err := fn(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		f.stub.commit()
	}
	f.as("finance")
	finance := mustJSON(Finance{TotalCents: 1000, Currency: "BRL", Supplier: "S", Document: "D", Salt: strings.Repeat("s", 32)})
	op1, op2, op3, op4 := f.nextOp(), f.nextOp(), f.nextOp(), f.nextOp()
	call("RegisterReceipt", []string{op1, entry}, map[string][]byte{"finance": finance}, func() (string, error) {
		return c.RegisterReceipt(f.ctx, op1, entry, "Dipirona", "LOT", "2030-01-01", 100)
	})
	f.as("stock")
	call("SendTransfer", []string{op2, move}, nil, func() (string, error) {
		return c.SendTransfer(f.ctx, op2, move, "ALMOX", "UBS-A", `[{"entryId":"`+entry+`","parentMovementId":"","start":0,"end":40}]`)
	})
	f.as("ubsA")
	call("ConfirmTransfer", []string{op3, move}, nil, func() (string, error) { return c.ConfirmTransfer(f.ctx, op3, move) })
	patient := mustJSON(Patient{CPF: cpf1, Salt: strings.Repeat("p", 32)})
	call("Dispense", []string{op4, disp}, map[string][]byte{"patient": patient}, func() (string, error) {
		return c.Dispense(f.ctx, op4, disp, "UBS-A", `[{"entryId":"`+entry+`","parentMovementId":"`+move+`","start":0,"end":10}]`)
	})
	stockA := f.query(c.GetStock(f.ctx, "UBS-A"))
	stockAlmox := f.query(c.GetStock(f.ctx, "ALMOX"))
	if stockA["custody"] != 30.0 || stockAlmox["custody"] != 60.0 {
		t.Fatalf("estoques: %v %v", stockA, stockAlmox)
	}
	trace, err := c.GetTrace(f.ctx, disp)
	if err != nil || !strings.Contains(trace, move) {
		t.Fatalf("GetTrace: %s %v", trace, err)
	}
	// Entradas antigas (sem evento) não entram na seleção FEFO dos eventos.
	assertCode(t, f.record("ubs-a-disp-legado", tipoDispensacao, "UBS-A", nil, map[string]any{"cpf": cpf1, "itens": []any{stockLine(1)}}), "MEDLOG_INSUFFICIENT_STOCK")
	f.stub.args = [][]byte{[]byte("ConfirmTransfer"), []byte(op3), []byte(move)}
	f.stub.transient = nil
	if _, err = c.ConfirmTransfer(f.ctx, f.nextOp(), move); err == nil || !strings.Contains(err.Error(), "transfer already confirmed") {
		t.Fatalf("confirmação repetida: %v", err)
	}
}

// TestEventTraceTruncatesManyChildren verifica o aviso de truncamento quando há filhos em excesso.
func TestEventTraceTruncatesManyChildren(t *testing.T) {
	f := newEventFixture(t)
	f.purchaseChain()
	f.stockChain()
	f.as("ubsA")
	for i := 0; i <= traceLimit; i++ {
		f.must(fmt.Sprintf("ubs-a-corr-n%03d", i), tipoCorrecao, "UBS-A", []string{"ubs-a-disp-0001"}, map[string]any{"motivo": "nota", "alteracoes": map[string]any{"payload.obs": map[string]any{"de": i, "para": i + 1}}})
	}
	trace := f.query(f.c.TraceEvent(f.ctx, "ubs-a-disp-0001"))
	if trace["truncado"] != true || len(trace["descendentes"].([]any)) == 0 || len(trace["descendentes"].([]any)) >= traceLimit+1 {
		t.Fatalf("rastreio deveria vir parcial: truncado=%v descendentes=%d", trace["truncado"], len(trace["descendentes"].([]any)))
	}
}

// TestLegacyMethodsRejectEventStock confere a recusa de movimentar estoque de eventos pelos métodos antigos.
func TestLegacyMethodsRejectEventStock(t *testing.T) {
	f := newEventFixture(t)
	f.purchaseChain()
	c := &Contract{}
	entry := derivedID("almox-rec-a1")
	f.as("stock")
	op := f.nextOp()
	f.stub.args = [][]byte{[]byte("SendTransfer"), []byte(op), []byte(strings.Repeat("d", 32))}
	f.stub.transient = nil
	_, err := c.SendTransfer(f.ctx, op, strings.Repeat("d", 32), "ALMOX", "UBS-A", `[{"entryId":"`+entry+`","parentMovementId":"","start":0,"end":10}]`)
	assertCode(t, err, "MEDLOG_VALIDATION")
	f.stub.rollback()
	f.must("almox-env-legado", tipoEnvio, "ALMOX", nil, map[string]any{"destino": "UBS-A", "itens": []any{stockLine(10)}})
	f.as("ubsA")
	op = f.nextOp()
	move := derivedID("almox-env-legado")
	f.stub.args = [][]byte{[]byte("ConfirmTransfer"), []byte(op), []byte(move)}
	f.stub.transient = nil
	_, err = c.ConfirmTransfer(f.ctx, op, move)
	assertCode(t, err, "MEDLOG_VALIDATION")
	f.stub.rollback()
	f.must("ubs-a-conf-legado", tipoConfirmacao, "UBS-A", []string{"almox-env-legado"}, map[string]any{})
	op = f.nextOp()
	f.stub.args = [][]byte{[]byte("Dispense"), []byte(op), []byte(strings.Repeat("c", 32))}
	f.stub.transient = map[string][]byte{"patient": mustJSON(Patient{CPF: cpf1, Salt: strings.Repeat("p", 32)})}
	_, err = c.Dispense(f.ctx, op, strings.Repeat("c", 32), "UBS-A", `[{"entryId":"`+entry+`","parentMovementId":"`+move+`","start":0,"end":1}]`)
	assertCode(t, err, "MEDLOG_VALIDATION")
	f.stub.rollback()
	position := f.query(f.c.GetPositionAt(f.ctx, "UBS-A", f.stub.now.Add(time.Hour).Format(time.RFC3339)))
	if items := position["itens"].([]any); len(items) != 1 || items[0].(map[string]any)["quantidade"] != 10.0 {
		t.Fatalf("posição da UBS-A: %v", position)
	}
}
