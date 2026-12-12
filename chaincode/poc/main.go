package main

import (
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// main inicializa o contrato e inicia o chaincode.
func main() {
	cc, e := contractapi.NewChaincode(&Contract{})
	if e != nil {
		panic(e)
	}
	if e = startChaincode(cc); e != nil {
		panic(e)
	}
}
