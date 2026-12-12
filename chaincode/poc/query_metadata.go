package main

// GetEvaluateTransactions lista as consultas marcadas para avaliação nos metadados do contrato.
func (c *Contract) GetEvaluateTransactions() []string {
	return []string{
		"GetMedication", "GetUnit", "GetOperation", "ListMedications", "ListUnits",
		"GetStock", "GetInventory", "GetMovement", "GetTrace", "GetPatientHistory",
		"GetEntryFinance", "GetDispenseCost",
		"GetEvent", "QueryEvents", "TraceEvent", "GetPositionAt", "GetPatientDispensations", "GetPurchaseBalance",
	}
}
