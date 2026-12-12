// MedLog NET-05 isolated proof. See README.md for scope and responsibilities.
package main

import (
	"fmt"
	"os"

	"github.com/hyperledger/fabric-chaincode-go/v2/shim"
	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// startChaincode supports the peer-launched process and the official external server.
func startChaincode(cc *contractapi.ContractChaincode) error {
	server, err := configuredChaincodeServer(cc)
	if err != nil {
		return err
	}
	if server != nil {
		return server.Start()
	}
	return cc.Start()
}

// configuredChaincodeServer never falls back to plaintext when server mode is selected.
// ChaincodeServer.Start validates the PEM key pair and client CA before listening.
func configuredChaincodeServer(cc shim.Chaincode) (*shim.ChaincodeServer, error) {
	address := os.Getenv("CHAINCODE_SERVER_ADDRESS")
	if address == "" {
		return nil, nil
	}
	id := os.Getenv("CHAINCODE_ID")
	if id == "" {
		return nil, fmt.Errorf("CHAINCODE_ID is required in server mode")
	}
	cert, err := requiredTLSFile("CHAINCODE_TLS_CERT_FILE")
	if err != nil {
		return nil, err
	}
	key, err := requiredTLSFile("CHAINCODE_TLS_KEY_FILE")
	if err != nil {
		return nil, err
	}
	clientCA, err := requiredTLSFile("CHAINCODE_TLS_CLIENT_CA_FILE")
	if err != nil {
		return nil, err
	}
	return &shim.ChaincodeServer{
		CCID: id, Address: address, CC: cc,
		TLSProps: shim.TLSProperties{
			Disabled: false, Key: key, Cert: cert, ClientCACerts: clientCA,
		},
	}, nil
}

func requiredTLSFile(name string) ([]byte, error) {
	path := os.Getenv(name)
	if path == "" {
		return nil, fmt.Errorf("%s is required in server mode", name)
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("cannot read %s: %w", name, err)
	}
	if len(content) == 0 {
		return nil, fmt.Errorf("%s must not be empty", name)
	}
	return content, nil
}
