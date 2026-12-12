package main

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// Consultas evaluate dos eventos (docs/eventos.md, seção 4). Eventos de compra
// (restrictedEvent) só aparecem para canPurchase, canApprove ou canFinanceRead.
// Isso é controle de acesso do contrato: o estado público continua replicado
// em todos os peers do canal.

const (
	traceLimit       = 500
	positionLimit    = 10000
	patientLimit     = 1000
	maxFilterBytes   = 2048
	traceRelationRef = "referencia"
	traceRelationUse = "consumo"
)

type eventPrivateView struct {
	Nucleo  json.RawMessage `json:"nucleo"`
	Payload string          `json:"payload"`
}

type eventView struct {
	EventRecord
	Privado *eventPrivateView `json:"privado,omitempty"`
}

// canReadCollection decide se o chamador recebe a parte privada. Ambas as
// organizações participam de eventsNetwork e patientsNetwork (decisão D04).
func canReadCollection(who Identity, collection string) bool {
	if collection == colFinance {
		return who.MSPID == "Org1MSP" && canSeePurchases(who)
	}
	return true
}

func visibleEvent(ctx contractapi.TransactionContextInterface, who Identity, eventoID string) (EventRecord, error) {
	var rec EventRecord
	if !validEventID(eventoID) {
		return rec, validation("eventoId inválido")
	}
	if err := read(ctx, "event:"+eventoID, &rec); err != nil {
		return rec, err
	}
	if restrictedEvent(rec) && !canSeePurchases(who) {
		return rec, forbidden("evento de compra restrito")
	}
	return rec, nil
}

func (c *Contract) GetEvent(ctx contractapi.TransactionContextInterface, eventoID string) (string, error) {
	who, err := participant(ctx)
	if err != nil {
		return "", err
	}
	rec, err := visibleEvent(ctx, who, eventoID)
	if err != nil {
		return "", err
	}
	view := eventView{EventRecord: rec}
	if canReadCollection(who, rec.Colecao) {
		raw, err := ctx.GetStub().GetPrivateData(rec.Colecao, "event:"+eventoID)
		if err != nil {
			return "", err
		}
		if raw != nil {
			var p EventPrivate
			if err = json.Unmarshal(raw, &p); err != nil {
				return "", err
			}
			view.Privado = &eventPrivateView{p.Nucleo, p.Payload}
		}
	}
	return encode(view)
}

type eventFilter struct {
	Tipo          string `json:"tipo"`
	Unidade       string `json:"unidade"`
	MedicamentoID string `json:"medicamentoId"`
	Lote          string `json:"lote"`
	RecebimentoID string `json:"recebimentoId"`
	Referencia    string `json:"referencia"`
	De            string `json:"de"`
	Ate           string `json:"ate"`
}

// eventQuery monta a consulta CouchDB somente com valores validados e
// serializados por json.Marshal; o filtro nunca é repassado como seletor.
func eventQuery(raw string, who Identity) (string, error) {
	var f eventFilter
	if strings.TrimSpace(raw) != "" {
		if err := strictDecode([]byte(raw), maxFilterBytes, &f); err != nil {
			return "", err
		}
	}
	selector := map[string]any{"docType": "event"}
	sortFields := []any{map[string]string{"docType": "asc"}}
	if f.Tipo != "" {
		if !eventTypes[f.Tipo] {
			return "", validation("tipo de evento inválido")
		}
		if (f.Tipo == tipoRequisicao || f.Tipo == tipoProcesso || f.Tipo == tipoEmpenho) && !canSeePurchases(who) {
			return "", forbidden("evento de compra restrito")
		}
		selector["tipo"] = f.Tipo
		sortFields = append(sortFields, map[string]string{"tipo": "asc"})
	}
	if f.Unidade != "" {
		if !validLocationID(f.Unidade) {
			return "", validation("unidade inválida")
		}
		selector["unidade"] = f.Unidade
	}
	item := map[string]any{}
	if f.MedicamentoID != "" {
		if err := validID(f.MedicamentoID); err != nil {
			return "", err
		}
		item["medicamentoId"] = f.MedicamentoID
	}
	if f.Lote != "" {
		if !validText(f.Lote, 64) {
			return "", validation("lote inválido")
		}
		item["lote"] = f.Lote
	}
	if f.RecebimentoID != "" {
		if !validEventID(f.RecebimentoID) {
			return "", validation("recebimentoId inválido")
		}
		item["recebimentoId"] = f.RecebimentoID
	}
	if len(item) > 0 {
		selector["nucleoPublico.itens"] = map[string]any{"$elemMatch": item}
	}
	if f.Referencia != "" {
		if !validEventID(f.Referencia) {
			return "", validation("referência inválida")
		}
		selector["referencias"] = map[string]any{"$elemMatch": map[string]string{"$eq": f.Referencia}}
	}
	// dataEventoUtc sempre consta do seletor para o CouchDB poder usar o
	// índice de ordenação também sem intervalo.
	dates := map[string]string{"$gte": ""}
	if f.De != "" {
		t, ok := parseZonedTime(f.De)
		if !ok {
			return "", validation("de deve ser RFC 3339 com fuso")
		}
		dates["$gte"] = ledgerTime(t)
	}
	if f.Ate != "" {
		t, ok := parseZonedTime(f.Ate)
		if !ok {
			return "", validation("ate deve ser RFC 3339 com fuso")
		}
		dates["$lte"] = ledgerTime(t)
		if dates["$gte"] > dates["$lte"] {
			return "", validation("intervalo de datas invertido")
		}
	}
	selector["dataEventoUtc"] = dates
	if !canSeePurchases(who) {
		selector["$and"] = []any{
			map[string]any{"tipo": map[string]any{"$nin": []string{tipoRequisicao, tipoProcesso, tipoEmpenho}}},
			map[string]any{"$or": []any{
				map[string]any{"tipo": map[string]string{"$ne": tipoCorrecao}},
				map[string]any{"colecao": map[string]string{"$ne": colFinance}},
			}},
		}
	}
	sortFields = append(sortFields, map[string]string{"dataEventoUtc": "asc"})
	b, err := json.Marshal(map[string]any{"selector": selector, "sort": sortFields})
	return string(b), err
}

// QueryEvents pagina eventos por consulta rica, em ordem de dataEvento (UTC).
func (c *Contract) QueryEvents(ctx contractapi.TransactionContextInterface, filterJSON string, pageSize int, bookmark string) (result string, err error) {
	who, err := participant(ctx)
	if err != nil {
		return "", err
	}
	if err = validPage(pageSize, bookmark); err != nil {
		return "", err
	}
	query, err := eventQuery(filterJSON, who)
	if err != nil {
		return "", err
	}
	iterator, metadata, err := ctx.GetStub().GetQueryResultWithPagination(query, int32(pageSize), bookmark)
	if err != nil {
		return "", err
	}
	if iterator == nil {
		return "", fmt.Errorf("event iterator unavailable")
	}
	defer func() {
		if closeErr := iterator.Close(); err == nil && closeErr != nil {
			result, err = "", closeErr
		}
	}()
	if metadata == nil {
		return "", fmt.Errorf("event pagination metadata unavailable")
	}
	page := catalogPage[EventRecord]{Items: []EventRecord{}, Bookmark: metadata.Bookmark, FetchedRecordsCount: metadata.FetchedRecordsCount}
	for iterator.HasNext() {
		row, nextErr := iterator.Next()
		if nextErr != nil {
			return "", nextErr
		}
		var rec EventRecord
		if row == nil || json.Unmarshal(row.Value, &rec) != nil || rec.DocType != "event" || len(page.Items) >= pageSize ||
			(restrictedEvent(rec) && !canSeePurchases(who)) {
			return "", fmt.Errorf("unexpected event query result")
		}
		page.Items = append(page.Items, rec)
	}
	if int(page.FetchedRecordsCount) != len(page.Items) {
		return "", fmt.Errorf("event page count mismatch")
	}
	if page.FetchedRecordsCount < int32(pageSize) {
		page.Bookmark = ""
	}
	return encode(page)
}

// queryEventRecords executa uma consulta rica sem paginação (somente evaluate)
// e recusa resultados acima de limit.
func queryEventRecords(ctx contractapi.TransactionContextInterface, selector map[string]any, limit int) ([]EventRecord, error) {
	rows, overflow, err := queryEventRecordsUpTo(ctx, selector, limit)
	if err == nil && overflow {
		return nil, validation("consulta excede o limite de eventos")
	}
	return rows, err
}

// queryEventRecordsUpTo devolve no máximo limit registros e indica se havia mais.
func queryEventRecordsUpTo(ctx contractapi.TransactionContextInterface, selector map[string]any, limit int) (rows []EventRecord, overflow bool, err error) {
	query, err := json.Marshal(map[string]any{"selector": selector})
	if err != nil {
		return nil, false, err
	}
	iterator, err := ctx.GetStub().GetQueryResult(string(query))
	if err != nil {
		return nil, false, err
	}
	if iterator == nil {
		return nil, false, fmt.Errorf("event iterator unavailable")
	}
	defer func() {
		if closeErr := iterator.Close(); err == nil && closeErr != nil {
			rows, overflow, err = nil, false, closeErr
		}
	}()
	rows = []EventRecord{}
	for iterator.HasNext() {
		row, nextErr := iterator.Next()
		if nextErr != nil {
			return nil, false, nextErr
		}
		var rec EventRecord
		if row == nil || json.Unmarshal(row.Value, &rec) != nil || rec.DocType != "event" {
			return nil, false, fmt.Errorf("unexpected event query result")
		}
		if len(rows) >= limit {
			return rows, true, nil
		}
		rows = append(rows, rec)
	}
	return rows, false, nil
}

// traceNode serializa um nó; eventos restritos viram {eventoId, tipo, oculto}.
func traceNode(rec EventRecord, who Identity, linkedTo, relation string) (map[string]any, error) {
	node := map[string]any{"eventoId": rec.EventoID, "tipo": rec.Tipo, "oculto": true}
	if !restrictedEvent(rec) || canSeePurchases(who) {
		b, err := json.Marshal(rec)
		if err != nil {
			return nil, err
		}
		node = map[string]any{}
		if err = json.Unmarshal(b, &node); err != nil {
			return nil, err
		}
	}
	if linkedTo != "" {
		node["ligadoA"] = linkedTo
		node["relacao"] = relation
	}
	return node, nil
}

type traceEdge struct {
	rec      EventRecord
	linkedTo string
	relation string
}

// traceChildren devolve quem referencia o evento e, para RECEBIMENTO, as
// saídas que consomem o recebimento em qualquer unidade. Cada saída é ligada
// ao recebimento (consumo na própria unidade) ou à confirmação da remessa que
// trouxe o estoque, conforme a procedência gravada nas alocações.
// Acima de traceLimit filhos, devolve os primeiros e indica truncamento, em vez
// de recusar o rastreio inteiro (docs/eventos.md, seção 8).
func traceChildren(ctx contractapi.TransactionContextInterface, rec EventRecord) ([]traceEdge, bool, error) {
	edges := []traceEdge{}
	refs, truncated, err := queryEventRecordsUpTo(ctx, map[string]any{"docType": "event", "referencias": map[string]any{"$elemMatch": map[string]string{"$eq": rec.EventoID}}}, traceLimit)
	if err != nil {
		return nil, false, err
	}
	for _, child := range refs {
		edges = append(edges, traceEdge{child, rec.EventoID, traceRelationRef})
	}
	if rec.Tipo != tipoRecebimento {
		return edges, truncated, nil
	}
	consumers, more, err := queryEventRecordsUpTo(ctx, map[string]any{"docType": "event", "nucleoPublico.itens": map[string]any{"$elemMatch": map[string]string{"recebimentoId": rec.EventoID}}}, traceLimit)
	if err != nil {
		return nil, false, err
	}
	truncated = truncated || more
	sends, confirmations := map[string]string{}, map[string]string{}
	for _, c := range consumers {
		if c.Tipo == tipoEnvio {
			sends[derivedID(c.EventoID)] = c.EventoID
		}
		if c.Tipo == tipoConfirmacao && len(c.Referencias) == 1 {
			confirmations[c.Referencias[0]] = c.EventoID
		}
	}
	entryID := derivedID(rec.EventoID)
	prefix := map[string]string{tipoEnvio: "movement:", tipoDispensacao: "dispense:", tipoPerda: "loss:"}
	for _, c := range consumers {
		key, isExit := prefix[c.Tipo]
		if !isExit {
			continue // a confirmação chega pela referência ao envio
		}
		var m Movement
		if err = read(ctx, key+derivedID(c.EventoID), &m); err != nil {
			return nil, false, err
		}
		linked := rec.EventoID
		for _, a := range m.Allocations {
			if a.EntryID == entryID && a.ParentMovementID != "" {
				if send, found := sends[a.ParentMovementID]; found {
					linked = send
					if confirmation, ok := confirmations[send]; ok {
						linked = confirmation
					}
				}
				break
			}
		}
		edges = append(edges, traceEdge{c, linked, traceRelationUse})
	}
	return edges, truncated, nil
}

// TraceEvent devolve ancestrais (referências, recursivamente) e descendentes,
// com até traceLimit nós; truncado indica que o limite foi atingido.
func (c *Contract) TraceEvent(ctx contractapi.TransactionContextInterface, eventoID string) (string, error) {
	who, err := participant(ctx)
	if err != nil {
		return "", err
	}
	root, err := visibleEvent(ctx, who, eventoID)
	if err != nil {
		return "", err
	}
	rootNode, err := traceNode(root, who, "", "")
	if err != nil {
		return "", err
	}
	count, truncated, partialChildren := 1, false, false
	ancestors, descendants := []map[string]any{}, []map[string]any{}
	seen := map[string]bool{root.EventoID: true}
	queue := []EventRecord{root}
	for i := 0; i < len(queue) && !truncated; i++ {
		for _, ref := range queue[i].Referencias {
			if seen[ref] {
				continue
			}
			if count >= traceLimit {
				truncated = true
				break
			}
			var rec EventRecord
			if err = read(ctx, "event:"+ref, &rec); err != nil {
				return "", err
			}
			node, err := traceNode(rec, who, queue[i].EventoID, traceRelationRef)
			if err != nil {
				return "", err
			}
			seen[ref] = true
			count++
			ancestors = append(ancestors, node)
			queue = append(queue, rec)
		}
	}
	seen = map[string]bool{root.EventoID: true}
	queue = []EventRecord{root}
	type ordered struct {
		key  string
		node map[string]any
	}
	found := []ordered{}
	for i := 0; i < len(queue) && !truncated; i++ {
		edges, partial, err := traceChildren(ctx, queue[i])
		if err != nil {
			return "", err
		}
		// Filhos além do limite da consulta: o rastreio continua nos demais ramos.
		partialChildren = partialChildren || partial
		sort.Slice(edges, func(a, b int) bool {
			return edges[a].rec.RecordedAt+edges[a].rec.EventoID < edges[b].rec.RecordedAt+edges[b].rec.EventoID
		})
		for _, edge := range edges {
			if seen[edge.rec.EventoID] {
				continue
			}
			if count >= traceLimit {
				truncated = true
				break
			}
			node, err := traceNode(edge.rec, who, edge.linkedTo, edge.relation)
			if err != nil {
				return "", err
			}
			seen[edge.rec.EventoID] = true
			count++
			found = append(found, ordered{edge.rec.RecordedAt + "\x00" + edge.rec.EventoID, node})
			queue = append(queue, edge.rec)
		}
	}
	sort.SliceStable(found, func(a, b int) bool { return found[a].key < found[b].key })
	for _, item := range found {
		descendants = append(descendants, item.node)
	}
	return encode(map[string]any{"evento": rootNode, "ancestrais": ancestors, "descendentes": descendants, "truncado": truncated || partialChildren})
}

type PositionItem struct {
	MedicamentoID string `json:"medicamentoId"`
	Lote          string `json:"lote"`
	RecebimentoID string `json:"recebimentoId"`
	Validade      string `json:"validade"`
	Quantidade    int64  `json:"quantidade"`
}

// GetPositionAt reconstrói o estoque da unidade com os eventos gravados no
// ledger até ate (recordedAt, não dataEvento). Remessas em trânsito não
// pertencem nem à origem nem ao destino, como em GetInventory.
func (c *Contract) GetPositionAt(ctx contractapi.TransactionContextInterface, unidade, ate string) (string, error) {
	if _, err := participant(ctx); err != nil {
		return "", err
	}
	if _, err := registeredUnit(ctx, unidade); err != nil {
		return "", err
	}
	limit, ok := parseZonedTime(ate)
	if !ok {
		return "", validation("ate deve ser RFC 3339 com fuso")
	}
	rows, err := queryEventRecords(ctx, map[string]any{
		"docType": "event", "unidade": unidade,
		"recordedAt": map[string]string{"$lte": ledgerTime(limit)},
		"tipo":       map[string]any{"$in": []string{tipoRecebimento, tipoConfirmacao, tipoEnvio, tipoDispensacao, tipoPerda}},
	}, positionLimit)
	if err != nil {
		return "", err
	}
	items := map[string]*PositionItem{}
	for _, rec := range rows {
		sign := int64(-1)
		if rec.Tipo == tipoRecebimento || rec.Tipo == tipoConfirmacao {
			sign = 1
		}
		for _, line := range rec.NucleoPublico.Itens {
			item, found := items[line.RecebimentoID]
			if !found {
				item = &PositionItem{MedicamentoID: line.MedicamentoID, Lote: line.Lote, RecebimentoID: line.RecebimentoID}
				items[line.RecebimentoID] = item
			}
			item.Quantidade += sign * line.Quantidade
		}
	}
	result := []PositionItem{}
	for _, item := range items {
		if item.Quantidade < 0 {
			return "", fmt.Errorf("inconsistent event position")
		}
		if item.Quantidade == 0 {
			continue
		}
		var entry Entry
		if err = read(ctx, "entry:"+derivedID(item.RecebimentoID), &entry); err != nil {
			return "", err
		}
		item.Validade = entry.Expiry
		result = append(result, *item)
	}
	sort.Slice(result, func(i, j int) bool {
		a, b := result[i], result[j]
		if a.MedicamentoID != b.MedicamentoID {
			return a.MedicamentoID < b.MedicamentoID
		}
		if a.Validade != b.Validade {
			return a.Validade < b.Validade
		}
		return a.RecebimentoID < b.RecebimentoID
	})
	return encode(map[string]any{"unidade": unidade, "ate": ate, "itens": result})
}

type PatientDispensation struct {
	EventoID   string       `json:"eventoId"`
	Unidade    string       `json:"unidade"`
	DataEvento string       `json:"dataEvento"`
	Itens      []PublicItem `json:"itens"`
	order      string
}

// GetPatientDispensations lista as dispensações registradas por evento para um
// CPF sintético, por consulta rica em patientsNetwork. O GetPatientHistory
// anterior (CPF em transient) foi mantido sem alteração.
func (c *Contract) GetPatientDispensations(ctx contractapi.TransactionContextInterface, cpf string) (result string, err error) {
	if _, err = participant(ctx); err != nil {
		return "", err
	}
	if !syntheticCPF.MatchString(cpf) {
		return "", validation("a prova aceita somente CPF sintético")
	}
	query, err := json.Marshal(map[string]any{"selector": map[string]any{"docType": "eventPrivate", "nucleo.cpf": cpf}})
	if err != nil {
		return "", err
	}
	iterator, err := ctx.GetStub().GetPrivateDataQueryResult(colPatients, string(query))
	if err != nil {
		return "", err
	}
	if iterator == nil {
		return "", fmt.Errorf("patient iterator unavailable")
	}
	defer func() {
		if closeErr := iterator.Close(); err == nil && closeErr != nil {
			result, err = "", closeErr
		}
	}()
	rows := []PatientDispensation{}
	for iterator.HasNext() {
		row, nextErr := iterator.Next()
		if nextErr != nil {
			return "", nextErr
		}
		var p EventPrivate
		if row == nil || json.Unmarshal(row.Value, &p) != nil || p.DocType != "eventPrivate" {
			return "", fmt.Errorf("unexpected patient query result")
		}
		if p.Tipo != tipoDispensacao {
			continue
		}
		if len(rows) >= patientLimit {
			return "", validation("consulta excede o limite de dispensações")
		}
		var rec EventRecord
		if err = read(ctx, "event:"+p.EventoID, &rec); err != nil {
			return "", err
		}
		rows = append(rows, PatientDispensation{rec.EventoID, rec.Unidade, rec.DataEvento, rec.NucleoPublico.Itens, rec.DataEventoUTC + "\x00" + rec.EventoID})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].order < rows[j].order })
	return encode(map[string]any{"cpf": cpf, "dispensacoes": rows})
}

type PurchaseBalanceLine struct {
	MedicamentoID         string `json:"medicamentoId"`
	Fornecedor            string `json:"fornecedor"`
	PrecoUnitarioCentavos int64  `json:"precoUnitarioCentavos"`
	Requisitado           int64  `json:"requisitado"`
	NoProcesso            int64  `json:"noProcesso"`
	Empenhado             int64  `json:"empenhado"`
	Recebido              int64  `json:"recebido"`
	Pendente              int64  `json:"pendente"`
	AEmpenhar             int64  `json:"aEmpenhar"`
}

// GetPurchaseBalance resume o processo por medicamento+fornecedor.
// requisitado é o total requisitado do medicamento (repetido em cada fornecedor),
// pendente = empenhado − recebido e aEmpenhar = noProcesso − empenhado.
func (c *Contract) GetPurchaseBalance(ctx contractapi.TransactionContextInterface, processoID string) (string, error) {
	who, err := participant(ctx)
	if err != nil {
		return "", err
	}
	if !who.Finance && !who.Purchase {
		return "", forbidden("consulta de compras negada")
	}
	rec, err := visibleEvent(ctx, who, processoID)
	if err != nil {
		return "", err
	}
	if rec.Tipo != tipoProcesso {
		return "", referenceInvalid("evento não é processo de compra")
	}
	var b PurchaseBalance
	if err = getPrivate(ctx, colFinance, "purchase:"+processoID, &b); err != nil {
		return "", err
	}
	requested := map[string]int64{}
	for _, r := range b.Requisitado {
		requested[r.MedicamentoID] = r.Quantidade
	}
	lines := []PurchaseBalanceLine{}
	for _, l := range b.Linhas {
		lines = append(lines, PurchaseBalanceLine{l.MedicamentoID, l.Fornecedor, l.PrecoUnitarioCentavos, requested[l.MedicamentoID], l.NoProcesso, l.Empenhado, l.Recebido, l.Empenhado - l.Recebido, l.NoProcesso - l.Empenhado})
	}
	return encode(map[string]any{
		"processoId": b.ProcessoID, "numeroProcesso": b.NumeroProcesso, "modalidade": b.Modalidade,
		"requisicoes": b.Requisicoes, "itens": lines, "empenhos": b.Empenhos, "recebimentos": b.Recebimentos,
	})
}
