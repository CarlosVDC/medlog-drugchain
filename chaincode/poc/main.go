// MedLog NET-05 isolated proof. See README.md for scope and responsibilities.
package main

import (
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

func main() {
	cc, e := contractapi.NewChaincode(&Contract{})
	if e != nil {
		panic(e)
	}
	if e = startChaincode(cc); e != nil {
		panic(e)
	}
}
