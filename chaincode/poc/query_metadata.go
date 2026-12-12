package main

// EvaluationContractInterface tags query methods in Contract API metadata.
// Clients still choose evaluate vs submit; the API exposes these only via evaluate.
// https://github.com/hyperledger/fabric-contract-api-go/blob/v2.2.0/contractapi/contract.go
func (c *Contract) GetEvaluateTransactions() []string {
	return []string{
		"GetMedication", "GetUnit", "GetOperation", "ListMedications", "ListUnits",
		"GetStock", "GetInventory", "GetMovement", "GetTrace", "GetPatientHistory",
		"GetEntryFinance", "GetDispenseCost",
		"GetEvent", "QueryEvents", "TraceEvent", "GetPositionAt", "GetPatientDispensations", "GetPurchaseBalance",
	}
}
