package main

import (
	"sort"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// Estoque e dispensação (docs/eventos.md, seção 3.2). As saídas reutilizam
// stock:<loc>, Allocation, Movement e Patient dos métodos anteriores.

func validStockItems(items []stockItem) error {
	if len(items) < 1 || len(items) > maxEventItems {
		return validation("quantidade de itens inválida")
	}
	for _, item := range items {
		if validID(item.MedicamentoID) != nil || !validQuantity(item.Quantidade) ||
			(item.Lote != "" && !validText(item.Lote, 64)) || (item.RecebimentoID != "" && !validEventID(item.RecebimentoID)) {
			return validation("item de estoque inválido")
		}
	}
	return nil
}

// selectFEFO escolhe, para cada item, intervalos da unidade que atendem ao
// filtro, em ordem de validade (empate por entryId, procedência e início).
// Só considera entradas criadas por RECEBIMENTO, para que posição e rastreio
// reconstruídos pelos eventos permaneçam coerentes. Vencidos ficam de fora,
// exceto quando allowExpired (PERDA por VENCIMENTO). Devolve as alocações e
// o resumo público com uma linha por recebimento consumido.
func selectFEFO(ctx contractapi.TransactionContextInterface, loc string, items []stockItem, day string, allowExpired bool) ([]Allocation, []PublicItem, error) {
	remaining, err := stock(ctx, loc)
	if err != nil {
		return nil, nil, err
	}
	entries := map[string]Entry{}
	chosen := []Allocation{}
	public := []PublicItem{}
	position := map[string]int{}
	for _, item := range items {
		candidates := []Allocation{}
		for _, a := range remaining {
			ent, found := entries[a.EntryID]
			if !found {
				if err = read(ctx, "entry:"+a.EntryID, &ent); err != nil {
					return nil, nil, err
				}
				entries[a.EntryID] = ent
			}
			if ent.EventID == "" || ent.Medication != item.MedicamentoID ||
				(item.Lote != "" && ent.Batch != item.Lote) ||
				(item.RecebimentoID != "" && ent.EventID != item.RecebimentoID) ||
				(!allowExpired && ent.Expiry < day) {
				continue
			}
			candidates = append(candidates, a)
		}
		sort.SliceStable(candidates, func(i, j int) bool {
			a, b := candidates[i], candidates[j]
			if ea, eb := entries[a.EntryID].Expiry, entries[b.EntryID].Expiry; ea != eb {
				return ea < eb
			}
			if a.EntryID != b.EntryID {
				return a.EntryID < b.EntryID
			}
			if a.ParentMovementID != b.ParentMovementID {
				return a.ParentMovementID < b.ParentMovementID
			}
			return a.Start < b.Start
		})
		need := item.Quantidade
		taken := []Allocation{}
		for _, a := range candidates {
			if need == 0 {
				break
			}
			take := min(need, a.End-a.Start)
			taken = append(taken, Allocation{a.EntryID, a.ParentMovementID, a.Start, a.Start + take})
			need -= take
		}
		if need > 0 {
			return nil, nil, insufficientStock()
		}
		if remaining, err = consume(remaining, taken); err != nil {
			return nil, nil, err
		}
		chosen = append(chosen, taken...)
		for _, a := range taken {
			ent := entries[a.EntryID]
			pos, found := position[ent.EventID]
			if !found {
				pos = len(public)
				position[ent.EventID] = pos
				public = append(public, PublicItem{MedicamentoID: ent.Medication, Lote: ent.Batch, RecebimentoID: ent.EventID})
			}
			public[pos].Quantidade += a.End - a.Start
		}
	}
	return chosen, public, nil
}

func recordTransferSend(in *eventInput) error {
	var n transferNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if !validLocationID(n.Destino) {
		return validation("destino inválido")
	}
	if err := validStockItems(n.Itens); err != nil {
		return err
	}
	id := derivedID(in.env.EventoID)
	if err := checkTransfer(in.ctx, id, in.env.Unidade, n.Destino); err != nil {
		if isNotFound(err) {
			return validation("destino não cadastrado")
		}
		return err
	}
	allocations, public, err := selectFEFO(in.ctx, in.env.Unidade, n.Itens, in.day, false)
	if err != nil {
		return err
	}
	if err = applyTransfer(in.ctx, in.who, id, in.env.Unidade, n.Destino, allocations); err != nil {
		return err
	}
	in.record.Colecao = colEvents
	in.record.NucleoPublico = PublicNucleus{Destino: n.Destino, Itens: public}
	return nil
}

func recordTransferConfirm(in *eventInput) error {
	var n emptyNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	send := in.refs[0]
	id := derivedID(send.EventoID)
	var m Movement
	if err := read(in.ctx, "movement:"+id, &m); err != nil {
		return err
	}
	if m.Destination != in.env.Unidade {
		return forbidden("unidade do evento não é o destino da remessa")
	}
	if m.Status != "IN_TRANSIT" {
		return referenceInvalid("remessa referenciada não está em trânsito")
	}
	if err := confirmMovement(in.ctx, in.who, id, m); err != nil {
		return err
	}
	in.record.Colecao = colEvents
	in.record.NucleoPublico = PublicNucleus{Origem: send.Unidade, Itens: send.NucleoPublico.Itens}
	return nil
}

func recordDispensation(in *eventInput) error {
	var n dispenseNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if !syntheticCPF.MatchString(n.CPF) {
		return validation("a prova aceita somente CPF sintético")
	}
	if err := validStockItems(n.Itens); err != nil {
		return err
	}
	id := derivedID(in.env.EventoID)
	if err := unique(in.ctx, "dispense:"+id); err != nil {
		return err
	}
	allocations, public, err := selectFEFO(in.ctx, in.env.Unidade, n.Itens, in.day, false)
	if err != nil {
		return err
	}
	if err = applyDispense(in.ctx, in.who, id, in.env.Unidade, allocations, Patient{CPF: n.CPF, Salt: in.salt}); err != nil {
		return err
	}
	in.record.Colecao = colPatients
	in.record.NucleoPublico = PublicNucleus{Itens: public}
	return nil
}

func recordLoss(in *eventInput) error {
	var n lossNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if !motivosPerda[n.Motivo] {
		return validation("motivo de perda inválido")
	}
	if err := validStockItems(n.Itens); err != nil {
		return err
	}
	id := derivedID(in.env.EventoID)
	if err := unique(in.ctx, "loss:"+id); err != nil {
		return err
	}
	allocations, public, err := selectFEFO(in.ctx, in.env.Unidade, n.Itens, in.day, n.Motivo == "VENCIMENTO")
	if err != nil {
		return err
	}
	if err = consumeStock(in.ctx, in.env.Unidade, allocations); err != nil {
		return err
	}
	if err = write(in.ctx, "loss:"+id, Movement{id, in.env.Unidade, "", "LOST", allocations, in.who.Name, ""}); err != nil {
		return err
	}
	in.record.Colecao = colEvents
	in.record.NucleoPublico = PublicNucleus{Motivo: n.Motivo, Itens: public}
	return nil
}

// recordCorrection anota um evento sem alterar o original nem o estoque.
func recordCorrection(in *eventInput) error {
	var n correctionNucleus
	if err := strictDecode(in.nucleo, maxNucleoBytes, &n); err != nil {
		return err
	}
	if !validText(n.Motivo, 500) || len(n.Alteracoes) < 1 || len(n.Alteracoes) > 50 {
		return validation("motivo ou alterações inválidos")
	}
	fields := make([]string, 0, len(n.Alteracoes))
	for field, change := range n.Alteracoes {
		if !validText(field, 120) || len(change.De) == 0 || len(change.Para) == 0 {
			return validation("alteração deve ter campo, de e para")
		}
		fields = append(fields, field)
	}
	sort.Strings(fields)
	target := in.refs[0]
	if target.Author != (Author{in.who.MSPID, in.who.Name}) && !in.who.Audit {
		return forbidden("correção exige o autor do evento ou canAudit")
	}
	in.record.Colecao = colEvents
	if target.Colecao == colFinance {
		// Quem não enxerga eventos de compra (restrictedEvent) não pode gravar
		// em financeAlmox um registro que depois não conseguiria ler nem conferir.
		if in.who.MSPID != "Org1MSP" || !canSeePurchases(in.who) {
			return forbidden("correção de compra exige a Org1 com acesso às compras")
		}
		in.record.Colecao = colFinance
	}
	in.record.NucleoPublico = PublicNucleus{Campos: fields}
	return nil
}
