package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

// TestServerModeRequiresAllTLSInputs confere a exigência de todos os arquivos TLS.
func TestServerModeRequiresAllTLSInputs(t *testing.T) {
	vars := []string{"CHAINCODE_ID", "CHAINCODE_TLS_CERT_FILE", "CHAINCODE_TLS_KEY_FILE", "CHAINCODE_TLS_CLIENT_CA_FILE"}
	for _, missing := range vars {
		t.Run(missing, func(t *testing.T) {
			t.Setenv("CHAINCODE_SERVER_ADDRESS", ":9999")
			file := filepath.Join(t.TempDir(), "non-secret-fixture.pem")
			if err := os.WriteFile(file, []byte("config fixture; not a real certificate"), 0600); err != nil {
				t.Fatal(err)
			}
			for _, key := range vars {
				t.Setenv(key, file)
			}
			t.Setenv(missing, "")
			server, err := configuredChaincodeServer(&contractapi.ContractChaincode{})
			if err == nil || server != nil || !strings.Contains(err.Error(), missing) {
				t.Fatalf("incomplete TLS configuration was not rejected: %v", err)
			}
		})
	}
}

// TestServerModePreservesMandatoryMutualTLS verifica a autenticação mútua obrigatória no servidor.
func TestServerModePreservesMandatoryMutualTLS(t *testing.T) {
	t.Setenv("CHAINCODE_SERVER_ADDRESS", ":9999")
	t.Setenv("CHAINCODE_ID", "fixture-package-id")
	t.Setenv("CHAINCODE_TLS_DISABLED", "true") // Esta opção não tem suporte e não pode desativar a exigência de TLS.
	values := map[string]string{
		"CHAINCODE_TLS_CERT_FILE":      "server certificate fixture",
		"CHAINCODE_TLS_KEY_FILE":       "server key fixture",
		"CHAINCODE_TLS_CLIENT_CA_FILE": "peer client CA fixture",
	}
	for key, value := range values {
		path := filepath.Join(t.TempDir(), key)
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv(key, path)
	}
	cc := &contractapi.ContractChaincode{}
	server, err := configuredChaincodeServer(cc)
	if err != nil {
		t.Fatal(err)
	}
	if server.CC != cc || server.CCID != "fixture-package-id" || server.Address != ":9999" || server.TLSProps.Disabled ||
		string(server.TLSProps.Cert) != values["CHAINCODE_TLS_CERT_FILE"] ||
		string(server.TLSProps.Key) != values["CHAINCODE_TLS_KEY_FILE"] ||
		string(server.TLSProps.ClientCACerts) != values["CHAINCODE_TLS_CLIENT_CA_FILE"] {
		t.Fatal("server lost contract identity or mandatory TLS material")
	}
	// O adaptador deve rejeitar certificados e chaves inválidos antes de abrir a porta.
	if err := server.Start(); err == nil {
		t.Fatal("malformed TLS unexpectedly accepted")
	}
}

// TestNoServerAddressPreservesPeerLaunchedMode confere a inicialização pelo peer sem endereço de servidor.
func TestNoServerAddressPreservesPeerLaunchedMode(t *testing.T) {
	t.Setenv("CHAINCODE_SERVER_ADDRESS", "")
	server, err := configuredChaincodeServer(&contractapi.ContractChaincode{})
	if err != nil || server != nil {
		t.Fatalf("peer-launched mode changed: %v", err)
	}
}
