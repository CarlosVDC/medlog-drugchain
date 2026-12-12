package main

import (
	"time"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// eventInput reúne o que os tratadores por tipo precisam. Cada tratador valida
// o núcleo, aplica os efeitos e preenche record.Colecao e record.NucleoPublico.
type eventInput struct {
	ctx     contractapi.TransactionContextInterface
	who     Identity
	env     EventEnvelope
	refs    []EventRecord
	nucleo  []byte
	payload []byte
	day     string
	salt    string
	record  *EventRecord
}

var eventHandlers = map[string]func(*eventInput) error{
	tipoRequisicao: recordRequisition, tipoProcesso: recordProcess, tipoEmpenho: recordCommitment,
	tipoRecebimento: recordPurchaseReceipt, tipoEnvio: recordTransferSend, tipoConfirmacao: recordTransferConfirm,
	tipoDispensacao: recordDispensation, tipoPerda: recordLoss, tipoCorrecao: recordCorrection,
}

// RecordEvent registra um evento de sistema de origem (docs/eventos.md).
// O envelope é público; nucleo e payload chegam em transient com bytes JCS e
// têm seus SHA-256 conferidos com payloadHash e nucleoHash. O autor vem do
// certificado; a idempotência segue o catálogo (opID por autor).
func (c *Contract) RecordEvent(ctx contractapi.TransactionContextInterface, opID, envelopeJSON, payloadHash, nucleoHash string) (string, error) {
	who, err := participant(ctx)
	if err != nil {
		return "", err
	}
	ts, err := ctx.GetStub().GetTxTimestamp()
	if err != nil {
		return "", err
	}
	if ts == nil || ts.CheckValid() != nil {
		return "", validation("invalid proposal timestamp")
	}
	now := time.Unix(ts.Seconds, int64(ts.Nanos)).UTC()
	env, when, err := parseEnvelope(envelopeJSON, now)
	if err != nil {
		return "", err
	}
	nucleo, payload, err := eventTransient(ctx, payloadHash, nucleoHash)
	if err != nil {
		return "", err
	}
	if err = authorizeEventType(ctx, who, env); err != nil {
		return "", err
	}
	content := struct {
		Envelope    EventEnvelope `json:"envelope"`
		PayloadHash string        `json:"payloadHash"`
		NucleoHash  string        `json:"nucleoHash"`
	}{env, payloadHash, nucleoHash}
	done, digest, err := catalogOperation(ctx, opID, "RecordEvent", env.EventoID, content)
	if err != nil || done {
		return digest, err
	}
	if err = unique(ctx, "event:"+env.EventoID); err != nil {
		return "", err
	}
	refs, err := loadReferences(ctx, env)
	if err != nil {
		return "", err
	}
	tx := ctx.GetStub().GetTxID()
	record := &EventRecord{
		DocType: "event", EventoID: env.EventoID, Tipo: env.Tipo, Versao: env.Versao, SistemaOrigem: env.SistemaOrigem,
		DataEvento: env.DataEvento, DataEventoUTC: ledgerTime(when), Unidade: env.Unidade, Referencias: env.Referencias,
		ResponsavelDeclarado: env.ResponsavelDeclarado, PayloadHash: payloadHash, NucleoHash: nucleoHash,
		RecordedAt: ledgerTime(now), TransactionID: tx, Author: Author{who.MSPID, who.Name},
	}
	// O sal dos registros privados reutilizados (Finance, Patient) é derivado
	// de forma determinística, pois todos os endossantes devem gravar o mesmo valor.
	salt := sha256Hex([]byte("medlog-salt\x00" + tx + "\x00" + string(nucleo) + "\x00" + string(payload)))
	in := &eventInput{ctx: ctx, who: who, env: env, refs: refs, nucleo: nucleo, payload: payload, day: businessDay(ts.Seconds), salt: salt, record: record}
	if err = eventHandlers[env.Tipo](in); err != nil {
		return "", err
	}
	private := EventPrivate{DocType: "eventPrivate", EventoID: env.EventoID, Tipo: env.Tipo, Nucleo: nucleo, Payload: string(payload), RecordedAt: record.RecordedAt}
	if err = putPrivate(ctx, record.Colecao, "event:"+env.EventoID, private); err != nil {
		return "", err
	}
	if err = write(ctx, "event:"+env.EventoID, record); err != nil {
		return "", err
	}
	return finishResource(ctx, opID, digest, "RecordEvent", "event", env.EventoID)
}
