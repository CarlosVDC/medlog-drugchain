package main

// CatalogMetadata reúne os dados da proposta assinada.
type CatalogMetadata struct {
	ID            string `json:"id"`
	SchemaVersion int    `json:"schemaVersion"`
	RecordedAt    string `json:"recordedAt"`
	TransactionID string `json:"transactionId"`
	Author        Author `json:"author"`
	Active        bool   `json:"active"`
}

type Author struct {
	MSPID string `json:"mspId"`
	ID    string `json:"id"`
}

type MedicationInput struct {
	Name             string `json:"name"`
	ActiveIngredient string `json:"activeIngredient"`
	Strength         string `json:"strength"`
	DosageForm       string `json:"dosageForm"`
	Unit             string `json:"unit"`
}

type Medication struct {
	CatalogMetadata
	MedicationInput
}

type UnitInput struct {
	Name  string `json:"name"`
	Type  string `json:"type"`
	MSPID string `json:"mspId"`
}

type Unit struct {
	CatalogMetadata
	UnitInput
}

// O recibo identifica a transação da operação. O Gateway confirma o estado da transação.
type OperationReceipt struct {
	OperationID   string `json:"operationId"`
	TransactionID string `json:"transactionId"`
	ResourceType  string `json:"resourceType"`
	ResourceID    string `json:"resourceId"`
	Method        string `json:"method"`
	SchemaVersion int    `json:"schemaVersion"`
	RecordedAt    string `json:"recordedAt"`
	Author        Author `json:"author"`
}
