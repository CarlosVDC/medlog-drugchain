package main

import "encoding/json"

// Tipos de evento v1 (docs/eventos.md, seção 3).
const (
	tipoRequisicao   = "REQUISICAO"
	tipoProcesso     = "PROCESSO_COMPRA"
	tipoEmpenho      = "EMPENHO"
	tipoRecebimento  = "RECEBIMENTO"
	tipoEnvio        = "TRANSFERENCIA_ENVIO"
	tipoConfirmacao  = "TRANSFERENCIA_CONFIRMACAO"
	tipoDispensacao  = "DISPENSACAO"
	tipoPerda        = "PERDA"
	tipoCorrecao     = "CORRECAO"
	colFinance       = "financeAlmox"
	colPatients      = "patientsNetwork"
	colEvents        = "eventsNetwork"
	maxEnvelopeBytes = 4096
	maxNucleoBytes   = 12288
	maxPayloadBytes  = 12288
	maxEventItems    = 100
	maxQuantity      = 1000000000
)

var eventTypes = map[string]bool{
	tipoRequisicao: true, tipoProcesso: true, tipoEmpenho: true, tipoRecebimento: true,
	tipoEnvio: true, tipoConfirmacao: true, tipoDispensacao: true, tipoPerda: true, tipoCorrecao: true,
}

// EventEnvelope é a parte fixa e pública recebida em argumento.
type EventEnvelope struct {
	EventoID             string   `json:"eventoId"`
	Tipo                 string   `json:"tipo"`
	Versao               int      `json:"versao"`
	SistemaOrigem        string   `json:"sistemaOrigem"`
	DataEvento           string   `json:"dataEvento"`
	Unidade              string   `json:"unidade"`
	Referencias          []string `json:"referencias"`
	ResponsavelDeclarado string   `json:"responsavelDeclarado"`
}

// PublicItem resume um item de estoque sem preço, fornecedor nem CPF.
// Validade e fabricante só aparecem no RECEBIMENTO.
type PublicItem struct {
	MedicamentoID string `json:"medicamentoId"`
	Lote          string `json:"lote"`
	RecebimentoID string `json:"recebimentoId"`
	Quantidade    int64  `json:"quantidade"`
	Validade      string `json:"validade,omitempty"`
	Fabricante    string `json:"fabricante,omitempty"`
}

// PublicNucleus é o recorte do núcleo que pode ficar no estado público.
// Nos eventos de compra fica vazio ({}).
type PublicNucleus struct {
	Destino string       `json:"destino,omitempty"`
	Origem  string       `json:"origem,omitempty"`
	Motivo  string       `json:"motivo,omitempty"`
	Itens   []PublicItem `json:"itens,omitempty"`
	Campos  []string     `json:"campos,omitempty"`
}

// EventRecord é gravado em event:<eventoId>. DataEventoUTC normaliza
// dataEvento em largura fixa, para ordenar e filtrar no CouchDB.
type EventRecord struct {
	DocType              string        `json:"docType"`
	EventoID             string        `json:"eventoId"`
	Tipo                 string        `json:"tipo"`
	Versao               int           `json:"versao"`
	SistemaOrigem        string        `json:"sistemaOrigem"`
	DataEvento           string        `json:"dataEvento"`
	DataEventoUTC        string        `json:"dataEventoUtc"`
	Unidade              string        `json:"unidade"`
	Referencias          []string      `json:"referencias"`
	ResponsavelDeclarado string        `json:"responsavelDeclarado,omitempty"`
	NucleoPublico        PublicNucleus `json:"nucleoPublico"`
	PayloadHash          string        `json:"payloadHash"`
	NucleoHash           string        `json:"nucleoHash"`
	Colecao              string        `json:"colecao"`
	RecordedAt           string        `json:"recordedAt"`
	TransactionID        string        `json:"transactionId"`
	Author               Author        `json:"author"`
}

// EventPrivate fica na coleção do evento, chave event:<eventoId>.
type EventPrivate struct {
	DocType    string          `json:"docType"`
	EventoID   string          `json:"eventoId"`
	Tipo       string          `json:"tipo"`
	Nucleo     json.RawMessage `json:"nucleo"`
	Payload    string          `json:"payload"`
	RecordedAt string          `json:"recordedAt"`
}

// Núcleos v1. Os campos não usam omitempty: a decodificação estrita compara as
// chaves recebidas com as chaves da estrutura serializada.
type requisitionItem struct {
	MedicamentoID string `json:"medicamentoId"`
	Quantidade    int64  `json:"quantidade"`
}
type requisitionNucleus struct {
	Itens []requisitionItem `json:"itens"`
}
type processItem struct {
	MedicamentoID         string `json:"medicamentoId"`
	Quantidade            int64  `json:"quantidade"`
	Fornecedor            string `json:"fornecedor"`
	PrecoUnitarioCentavos int64  `json:"precoUnitarioCentavos"`
}
type processNucleus struct {
	NumeroProcesso string        `json:"numeroProcesso"`
	Modalidade     string        `json:"modalidade"`
	Itens          []processItem `json:"itens"`
}
type commitmentItem struct {
	MedicamentoID         string `json:"medicamentoId"`
	Quantidade            int64  `json:"quantidade"`
	PrecoUnitarioCentavos int64  `json:"precoUnitarioCentavos"`
}
type commitmentNucleus struct {
	NumeroEmpenho string           `json:"numeroEmpenho"`
	Fornecedor    string           `json:"fornecedor"`
	Itens         []commitmentItem `json:"itens"`
}
type receiptNucleus struct {
	MedicamentoID        string `json:"medicamentoId"`
	Lote                 string `json:"lote"`
	Fabricante           string `json:"fabricante"`
	Validade             string `json:"validade"`
	QuantidadeEmbalagens int64  `json:"quantidadeEmbalagens"`
	UnidadesPorEmbalagem int64  `json:"unidadesPorEmbalagem"`
	Quantidade           int64  `json:"quantidade"`
}

// stockItem é a seleção flexível das saídas; lote e recebimentoId são filtros opcionais.
type stockItem struct {
	MedicamentoID string `json:"medicamentoId"`
	Lote          string `json:"lote"`
	RecebimentoID string `json:"recebimentoId"`
	Quantidade    int64  `json:"quantidade"`
}
type transferNucleus struct {
	Destino string      `json:"destino"`
	Itens   []stockItem `json:"itens"`
}
type emptyNucleus struct{}
type dispenseNucleus struct {
	CPF   string      `json:"cpf"`
	Itens []stockItem `json:"itens"`
}
type lossNucleus struct {
	Motivo string      `json:"motivo"`
	Itens  []stockItem `json:"itens"`
}
type correctionChange struct {
	De   json.RawMessage `json:"de"`
	Para json.RawMessage `json:"para"`
}
type correctionNucleus struct {
	Motivo     string                      `json:"motivo"`
	Alteracoes map[string]correctionChange `json:"alteracoes"`
}

// PurchaseBalance acumula a cadeia de compra de um processo em financeAlmox
// (chave purchase:<processoId>). Ler e gravar este documento na mesma
// transação faz o MVCC dos dados privados impedir saldos concorrentes.
type PurchaseBalance struct {
	DocType        string             `json:"docType"`
	ProcessoID     string             `json:"processoId"`
	NumeroProcesso string             `json:"numeroProcesso"`
	Modalidade     string             `json:"modalidade"`
	Requisicoes    []string           `json:"requisicoes"`
	Requisitado    []requisitionItem  `json:"requisitado"`
	Linhas         []PurchaseLine     `json:"linhas"`
	Empenhos       []PurchaseEmpenho  `json:"empenhos"`
	Recebimentos   []PurchaseReceived `json:"recebimentos"`
}

type PurchaseLine struct {
	MedicamentoID         string `json:"medicamentoId"`
	Fornecedor            string `json:"fornecedor"`
	PrecoUnitarioCentavos int64  `json:"precoUnitarioCentavos"`
	NoProcesso            int64  `json:"noProcesso"`
	Empenhado             int64  `json:"empenhado"`
	Recebido              int64  `json:"recebido"`
}

type PurchaseEmpenho struct {
	EventoID      string                `json:"eventoId"`
	NumeroEmpenho string                `json:"numeroEmpenho"`
	Fornecedor    string                `json:"fornecedor"`
	Itens         []PurchaseEmpenhoItem `json:"itens"`
}

type PurchaseEmpenhoItem struct {
	MedicamentoID         string `json:"medicamentoId"`
	Quantidade            int64  `json:"quantidade"`
	PrecoUnitarioCentavos int64  `json:"precoUnitarioCentavos"`
	Recebido              int64  `json:"recebido"`
}

type PurchaseReceived struct {
	EventoID      string `json:"eventoId"`
	EmpenhoID     string `json:"empenhoId"`
	MedicamentoID string `json:"medicamentoId"`
	Fornecedor    string `json:"fornecedor"`
	Lote          string `json:"lote"`
	Quantidade    int64  `json:"quantidade"`
	EntryID       string `json:"entryId"`
}
