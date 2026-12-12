package main

import (
	"fmt"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"strings"
	"time"
)

// RegisterReceipt registra a entrada e seus dados financeiros privados.
func (c *Contract) RegisterReceipt(ctx contractapi.TransactionContextInterface, op, id, med, batch, expiry string, q int64) (string, error) {
	who, e := participant(ctx)
	if e != nil {
		return "", e
	}
	if !who.Purchase {
		return "", forbidden("purchase denied")
	}
	done, d, e := operation(ctx, op)
	if e != nil || done {
		return d, e
	}
	if e = validID(id); e != nil {
		return "", e
	}
	if e = checkReceipt(ctx, id, med, batch, expiry, q); e != nil {
		return "", e
	}
	var f Finance
	if e = transient(ctx, "finance", &f); e != nil {
		return "", e
	}
	if !validFinance(f) {
		return "", fmt.Errorf("invalid finance")
	}
	if e = storeReceipt(ctx, who.Location, Entry{ID: id, Medication: med, Batch: batch, Expiry: expiry, Quantity: q}, f); e != nil {
		return "", e
	}
	return finish(ctx, op, d)
}

// checkReceipt valida quantidade, textos e validade (não vencida no dia da
// proposta, UTC−03) e exige que a entrada ainda não exista. Compartilhada por
// RegisterReceipt e pelo evento RECEBIMENTO.
func checkReceipt(ctx contractapi.TransactionContextInterface, id, med, batch, expiry string, q int64) error {
	if q <= 0 || q > 1000000000 || strings.TrimSpace(med) == "" || strings.TrimSpace(batch) == "" {
		return fmt.Errorf("invalid receipt")
	}
	date, e := time.Parse("2006-01-02", expiry)
	if e != nil {
		return fmt.Errorf("invalid expiry")
	}
	ts, e := ctx.GetStub().GetTxTimestamp()
	if e != nil {
		return e
	}
	if date.Format("2006-01-02") < businessDay(ts.Seconds) {
		return fmt.Errorf("expired receipt")
	}
	return unique(ctx, "entry:"+id)
}

// validFinance verifica os dados financeiros do recebimento.
func validFinance(f Finance) bool {
	return f.TotalCents > 0 && f.Currency == "BRL" && len(f.Salt) >= 32 && f.Supplier != "" && f.Document != ""
}

// storeReceipt grava o custo privado, a entrada pública e o intervalo inteiro
// da entrada no estoque da unidade.
func storeReceipt(ctx contractapi.TransactionContextInterface, loc string, entry Entry, f Finance) error {
	a, e := stock(ctx, loc)
	if e != nil {
		return e
	}
	a = append(a, Allocation{entry.ID, "", 0, entry.Quantity})
	if e = putPrivate(ctx, "financeAlmox", entry.ID, f); e != nil {
		return e
	}
	if e = write(ctx, "entry:"+entry.ID, entry); e != nil {
		return e
	}
	return write(ctx, "stock:"+loc, a)
}
