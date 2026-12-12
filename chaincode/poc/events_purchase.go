package main

import (
	"encoding/json"
	"sort"
	"time"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// Cadeia de compra. Todo o núcleo fica em
// financeAlmox; o saldo acumulado do processo fica em purchase:<processoId>.

// activeMedication confere se o medicamento está cadastrado e ativo.
func activeMedication(ctx contractapi.TransactionContextInterface, id string) error {
	if err := validID(id); err != nil {
		return err
	}
	var med Medication
	if err := read(ctx, "medication:"+id, &med); err != nil {
		if isNotFound(err) {
			return validation("medicamento não cadastrado")
		}
		return err
	}
	if !med.Active {
		return validation("medicamento inativo")
	}
	return nil
}

// validPrice confere os limites do preço.
func validPrice(p int64) bool { return p >= 1 && p <= maxQuantity }

// recordRequisition registra os itens requisitados para compra.
func recordRequisition(in *eventInput) error {
	var n requisitionNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if len(n.Itens) < 1 || len(n.Itens) > maxEventItems {
		return validation("quantidade de itens inválida")
	}
	seen := map[string]bool{}
	for _, item := range n.Itens {
		if err := activeMedication(in.ctx, item.MedicamentoID); err != nil {
			return err
		}
		if !validQuantity(item.Quantidade) || seen[item.MedicamentoID] {
			return validation("quantidade inválida ou medicamento repetido")
		}
		seen[item.MedicamentoID] = true
	}
	in.record.Colecao = colFinance
	return nil
}

// recordProcess registra o processo vinculado à requisição.
func recordProcess(in *eventInput) error {
	var n processNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if !validText(n.NumeroProcesso, 64) || !modalidades[n.Modalidade] {
		return validation("número do processo ou modalidade inválidos")
	}
	if len(n.Itens) < 1 || len(n.Itens) > maxEventItems {
		return validation("quantidade de itens inválida")
	}
	requested := map[string]int64{}
	for _, ref := range in.refs {
		var req requisitionNucleus
		if err := privateNucleus(in.ctx, colFinance, ref.EventoID, &req); err != nil {
			return err
		}
		for _, item := range req.Itens {
			requested[item.MedicamentoID] += item.Quantidade
		}
	}
	balance := PurchaseBalance{DocType: "purchaseBalance", ProcessoID: in.env.EventoID, NumeroProcesso: n.NumeroProcesso, Modalidade: n.Modalidade, Requisicoes: in.env.Referencias, Requisitado: []requisitionItem{}, Linhas: []PurchaseLine{}, Empenhos: []PurchaseEmpenho{}, Recebimentos: []PurchaseReceived{}}
	inProcess := map[string]int64{}
	for _, item := range n.Itens {
		if validID(item.MedicamentoID) != nil || !validQuantity(item.Quantidade) || !validText(item.Fornecedor, 80) || !validPrice(item.PrecoUnitarioCentavos) {
			return validation("item do processo inválido")
		}
		if requested[item.MedicamentoID] == 0 {
			return referenceInvalid("medicamento ausente das requisições referenciadas")
		}
		if findLine(&balance, item.MedicamentoID, item.Fornecedor) != nil {
			return validation("medicamento e fornecedor repetidos no processo")
		}
		inProcess[item.MedicamentoID] += item.Quantidade
		if inProcess[item.MedicamentoID] > requested[item.MedicamentoID] {
			return balanceExceeded("quantidade do processo excede a requisitada")
		}
		balance.Linhas = append(balance.Linhas, PurchaseLine{MedicamentoID: item.MedicamentoID, Fornecedor: item.Fornecedor, PrecoUnitarioCentavos: item.PrecoUnitarioCentavos, NoProcesso: item.Quantidade})
	}
	for med, q := range requested {
		balance.Requisitado = append(balance.Requisitado, requisitionItem{med, q})
	}
	sort.Slice(balance.Requisitado, func(i, j int) bool {
		return balance.Requisitado[i].MedicamentoID < balance.Requisitado[j].MedicamentoID
	})
	in.record.Colecao = colFinance
	return putPrivate(in.ctx, colFinance, "purchase:"+in.env.EventoID, balance)
}

// recordCommitment registra o empenho contra o saldo do processo.
func recordCommitment(in *eventInput) error {
	var n commitmentNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if !validText(n.NumeroEmpenho, 64) || !validText(n.Fornecedor, 80) {
		return validation("número do empenho ou fornecedor inválidos")
	}
	if len(n.Itens) < 1 || len(n.Itens) > maxEventItems {
		return validation("quantidade de itens inválida")
	}
	processID := in.refs[0].EventoID
	var balance PurchaseBalance
	if err := getPrivate(in.ctx, colFinance, "purchase:"+processID, &balance); err != nil {
		return err
	}
	empenho := PurchaseEmpenho{EventoID: in.env.EventoID, NumeroEmpenho: n.NumeroEmpenho, Fornecedor: n.Fornecedor, Itens: []PurchaseEmpenhoItem{}}
	seen := map[string]bool{}
	for _, item := range n.Itens {
		if validID(item.MedicamentoID) != nil || !validQuantity(item.Quantidade) || !validPrice(item.PrecoUnitarioCentavos) || seen[item.MedicamentoID] {
			return validation("item do empenho inválido ou repetido")
		}
		seen[item.MedicamentoID] = true
		line := findLine(&balance, item.MedicamentoID, n.Fornecedor)
		if line == nil || line.PrecoUnitarioCentavos != item.PrecoUnitarioCentavos {
			return referenceInvalid("item ausente do processo para o mesmo fornecedor e preço")
		}
		if line.Empenhado+item.Quantidade > line.NoProcesso {
			return balanceExceeded("quantidade empenhada excede a do processo")
		}
		line.Empenhado += item.Quantidade
		empenho.Itens = append(empenho.Itens, PurchaseEmpenhoItem{MedicamentoID: item.MedicamentoID, Quantidade: item.Quantidade, PrecoUnitarioCentavos: item.PrecoUnitarioCentavos})
	}
	balance.Empenhos = append(balance.Empenhos, empenho)
	in.record.Colecao = colFinance
	return putPrivate(in.ctx, colFinance, "purchase:"+processID, balance)
}

// recordPurchaseReceipt converte a compra em estoque reutilizando Entry,
// stock:<loc>, alocações e Finance (preço vem do empenho, não do cliente).
func recordPurchaseReceipt(in *eventInput) error {
	var n receiptNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if validID(n.MedicamentoID) != nil || !validText(n.Lote, 64) || !validText(n.Fabricante, 160) {
		return validation("medicamento, lote ou fabricante inválidos")
	}
	if expiry, err := time.Parse("2006-01-02", n.Validade); err != nil || expiry.Format("2006-01-02") != n.Validade || n.Validade < in.day {
		return validation("validade inválida ou vencida")
	}
	if !validQuantity(n.QuantidadeEmbalagens) || !validQuantity(n.UnidadesPorEmbalagem) || !validQuantity(n.Quantidade) ||
		n.QuantidadeEmbalagens*n.UnidadesPorEmbalagem != n.Quantidade {
		return validation("quantidade difere de embalagens × unidades por embalagem")
	}
	empenhoRef := in.refs[0]
	if len(empenhoRef.Referencias) != 1 {
		return referenceInvalid("empenho sem processo")
	}
	processID := empenhoRef.Referencias[0]
	var balance PurchaseBalance
	if err := getPrivate(in.ctx, colFinance, "purchase:"+processID, &balance); err != nil {
		return err
	}
	var empenho *PurchaseEmpenho
	for i := range balance.Empenhos {
		if balance.Empenhos[i].EventoID == empenhoRef.EventoID {
			empenho = &balance.Empenhos[i]
		}
	}
	if empenho == nil {
		return referenceInvalid("empenho ausente do saldo do processo")
	}
	var item *PurchaseEmpenhoItem
	for i := range empenho.Itens {
		if empenho.Itens[i].MedicamentoID == n.MedicamentoID {
			item = &empenho.Itens[i]
		}
	}
	if item == nil {
		return referenceInvalid("medicamento ausente do empenho")
	}
	if item.Recebido+n.Quantidade > item.Quantidade {
		return balanceExceeded("quantidade recebida excede a empenhada")
	}
	line := findLine(&balance, n.MedicamentoID, empenho.Fornecedor)
	if line == nil {
		return referenceInvalid("linha do processo ausente")
	}
	item.Recebido += n.Quantidade
	line.Recebido += n.Quantidade
	entryID := derivedID(in.env.EventoID)
	if err := checkReceipt(in.ctx, entryID, n.MedicamentoID, n.Lote, n.Validade, n.Quantidade); err != nil {
		return err
	}
	// Quantidade e preço ≤ 1e9, logo o total ≤ 1e18 cabe em int64.
	finance := Finance{TotalCents: n.Quantidade * item.PrecoUnitarioCentavos, Currency: "BRL", Supplier: empenho.Fornecedor, Document: empenho.NumeroEmpenho, Salt: in.salt}
	entry := Entry{ID: entryID, Medication: n.MedicamentoID, Batch: n.Lote, Expiry: n.Validade, Quantity: n.Quantidade, EventID: in.env.EventoID}
	if err := storeReceipt(in.ctx, in.env.Unidade, entry, finance); err != nil {
		return err
	}
	balance.Recebimentos = append(balance.Recebimentos, PurchaseReceived{EventoID: in.env.EventoID, EmpenhoID: empenhoRef.EventoID, MedicamentoID: n.MedicamentoID, Fornecedor: empenho.Fornecedor, Lote: n.Lote, Quantidade: n.Quantidade, EntryID: entryID})
	in.record.Colecao = colFinance
	in.record.NucleoPublico = PublicNucleus{Itens: []PublicItem{{MedicamentoID: n.MedicamentoID, Lote: n.Lote, RecebimentoID: in.env.EventoID, Quantidade: n.Quantidade, Validade: n.Validade, Fabricante: n.Fabricante}}}
	return putPrivate(in.ctx, colFinance, "purchase:"+processID, balance)
}

// findLine localiza a linha correspondente no conjunto de itens.
func findLine(b *PurchaseBalance, med, supplier string) *PurchaseLine {
	for i := range b.Linhas {
		if b.Linhas[i].MedicamentoID == med && b.Linhas[i].Fornecedor == supplier {
			return &b.Linhas[i]
		}
	}
	return nil
}

// privateNucleus lê o núcleo privado de um evento já gravado.
func privateNucleus(ctx contractapi.TransactionContextInterface, collection, eventoID string, v any) error {
	var p EventPrivate
	if err := getPrivate(ctx, collection, "event:"+eventoID, &p); err != nil {
		return err
	}
	return json.Unmarshal(p.Nucleo, v)
}
