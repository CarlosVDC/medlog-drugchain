package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
	"strings"
)

// operation verifica repetições pelos argumentos da transação.
func operation(ctx contractapi.TransactionContextInterface, op string) (bool, string, error) {
	return operationWithArgs(ctx, op, ctx.GetStub().GetArgs())
}

// catalogOperation verifica repetições pelo conteúdo canônico do cadastro.
func catalogOperation(ctx contractapi.TransactionContextInterface, op, method, id string, payload any) (bool, string, error) {
	canonical, err := json.Marshal(payload)
	if err != nil {
		return false, "", err
	}
	return operationWithArgs(ctx, op, [][]byte{[]byte(method), []byte(op), []byte(id), canonical})
}

// operationKey gera a chave da operação no escopo do autor.
func operationKey(ctx contractapi.TransactionContextInterface, op string) (string, Author, error) {
	if e := validID(op); e != nil {
		return "", Author{}, e
	}
	id, err := ctx.GetClientIdentity().GetID()
	if err != nil {
		return "", Author{}, err
	}
	msp, err := ctx.GetClientIdentity().GetMSPID()
	if err != nil {
		return "", Author{}, err
	}
	if id == "" || msp == "" {
		return "", Author{}, forbidden("application identity required")
	}
	scope := sha256.Sum256([]byte(msp + "\x00" + id))
	return "op:" + hex.EncodeToString(scope[:]) + ":" + op, Author{msp, id}, nil
}

// operationWithArgs compara os argumentos com o recibo e rejeita conflitos.
func operationWithArgs(ctx contractapi.TransactionContextInterface, op string, args [][]byte) (bool, string, error) {
	key, who, e := operationKey(ctx, op)
	if e != nil {
		return false, "", e
	}
	tr, e := ctx.GetStub().GetTransient()
	if e != nil {
		return false, "", e
	}
	b, e := json.Marshal(struct {
		Args      [][]byte
		Transient map[string][]byte
		Author    Author
	}{args, tr, who})
	if e != nil {
		return false, "", e
	}
	h := sha256.Sum256(b)
	digest := hex.EncodeToString(h[:])
	old, e := ctx.GetStub().GetState(key)
	if e != nil {
		return false, "", e
	}
	if old != nil {
		var o Operation
		if e = json.Unmarshal(old, &o); e != nil {
			return false, "", e
		}
		if o.Digest != digest {
			return false, "", idempotencyConflict()
		}
		return true, o.TransactionID, nil
	}
	return false, digest, nil
}

// finish grava o recibo a partir dos argumentos da transação.
func finish(ctx contractapi.TransactionContextInterface, op, digest string) (string, error) {
	args := ctx.GetStub().GetArgs()
	method, resourceID := "", ""
	if len(args) > 0 {
		pieces := strings.Split(string(args[0]), ":")
		method = pieces[len(pieces)-1]
	}
	if len(args) > 2 {
		resourceID = string(args[2])
	}
	resourceType := map[string]string{"RegisterMedication": "medication", "RegisterUnit": "unit", "RegisterReceipt": "entry", "SendTransfer": "movement", "ConfirmTransfer": "movement", "Dispense": "dispense"}[method]
	return finishResource(ctx, op, digest, method, resourceType, resourceID)
}

// finishResource grava o recibo da operação com recurso explícito; usado quando
// o ID do recurso não é o terceiro argumento (por exemplo, RecordEvent).
func finishResource(ctx contractapi.TransactionContextInterface, op, digest, method, resourceType, resourceID string) (string, error) {
	tx := ctx.GetStub().GetTxID()
	key, author, err := operationKey(ctx, op)
	if err != nil {
		return "", err
	}
	meta, err := catalogMetadata(ctx, "", Identity{MSPID: author.MSPID, Name: author.ID})
	if err != nil {
		return "", err
	}
	receipt := OperationReceipt{OperationID: op, TransactionID: tx, ResourceType: resourceType, ResourceID: resourceID, Method: method, SchemaVersion: 1, RecordedAt: meta.RecordedAt, Author: author}
	return tx, write(ctx, key, Operation{receipt, digest})
}

// GetOperation consulta o recibo no escopo do participante.
func (c *Contract) GetOperation(ctx contractapi.TransactionContextInterface, opID string) (string, error) {
	if _, err := participant(ctx); err != nil {
		return "", err
	}
	key, author, err := operationKey(ctx, opID)
	if err != nil {
		return "", err
	}
	var record Operation
	if err = read(ctx, key, &record); err != nil {
		return "", err
	}
	if record.Author != author {
		return "", forbidden("operation author does not match")
	}
	return encode(record.OperationReceipt)
}
