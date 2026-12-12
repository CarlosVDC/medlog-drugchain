package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/hyperledger/fabric-contract-api-go/v2/contractapi"
)

var (
	eventIDPattern    = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,63}$`)
	sourcePattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{1,31}$`)
	hashPattern       = regexp.MustCompile(`^[a-f0-9]{64}$`)
	syntheticCPF      = regexp.MustCompile(`^SYNTHETIC-CPF-[0-9A-Za-z-]{1,40}$`)
	modalidades       = map[string]bool{"PREGAO": true, "DISPENSA": true, "INEXIGIBILIDADE": true, "CONCORRENCIA": true, "OUTRA": true}
	motivosPerda      = map[string]bool{"VENCIMENTO": true, "AVARIA": true, "EXTRAVIO": true, "OUTRO": true}
	maxFutureEventAge = 5 * time.Minute
)

// validEventID valida o formato do identificador do evento.
func validEventID(id string) bool { return eventIDPattern.MatchString(id) }

// derivedID gera o identificador interno (32 hex) de entradas, remessas,
// dispensações e perdas criadas por um evento.
func derivedID(eventoID string) string {
	h := sha256.Sum256([]byte(eventoID))
	return hex.EncodeToString(h[:])[:32]
}

// ledgerTime usa largura fixa (nanossegundos) para que a ordem lexical do
// CouchDB coincida com a ordem temporal.
func ledgerTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000000000Z")
}

// parseZonedTime aceita somente RFC 3339 com fuso explícito.
func parseZonedTime(s string) (time.Time, bool) {
	if len(s) < 20 || len(s) > 40 {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	return t, err == nil
}

// validText exige texto não vazio, sem controles, até max caracteres e sem
// espaços nas extremidades (o hash cobre os bytes recebidos; não normalizamos).
func validText(s string, max int) bool {
	if s == "" || utf8.RuneCountInString(s) > max || !utf8.ValidString(s) {
		return false
	}
	for _, ch := range s {
		if unicode.IsControl(ch) {
			return false
		}
	}
	first, _ := utf8.DecodeRuneInString(s)
	last, _ := utf8.DecodeLastRuneInString(s)
	return !unicode.IsSpace(first) && !unicode.IsSpace(last)
}

// validQuantity confere os limites da quantidade.
func validQuantity(q int64) bool { return q >= 1 && q <= maxQuantity }

// checkJSONObject exige um único objeto JSON em UTF-8 válido, sem chaves
// repetidas em nenhum nível e com profundidade limitada.
func checkJSONObject(raw []byte, limit int) error {
	if len(raw) == 0 || len(raw) > limit || !utf8.Valid(raw) {
		return validation("objeto JSON ausente, grande demais ou com codificação inválida")
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	type frame struct {
		object bool
		keys   map[string]bool
		expect bool // em objeto: próximo token é chave
	}
	stack := []*frame{}
	first := true
	for {
		tok, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return validation("JSON inválido")
		}
		if first && tok != json.Delim('{') {
			return validation("objeto JSON exigido")
		}
		if !first && len(stack) == 0 {
			return validation("conteúdo extra após o objeto JSON")
		}
		first = false
		if n := len(stack); n > 0 && stack[n-1].object && stack[n-1].expect {
			if key, ok := tok.(string); ok {
				if stack[n-1].keys[key] {
					return validation("chave JSON repetida")
				}
				stack[n-1].keys[key] = true
				stack[n-1].expect = false
				continue
			}
		}
		switch tok {
		case json.Delim('{'), json.Delim('['):
			if len(stack) >= 32 {
				return validation("JSON aninhado demais")
			}
			stack = append(stack, &frame{object: tok == json.Delim('{'), keys: map[string]bool{}, expect: tok == json.Delim('{')})
			continue
		case json.Delim('}'), json.Delim(']'):
			stack = stack[:len(stack)-1]
		}
		if n := len(stack); n > 0 && stack[n-1].object {
			stack[n-1].expect = true
		}
	}
	if first || len(stack) != 0 {
		return validation("JSON incompleto")
	}
	return nil
}

// strictDecode decodifica em v rejeitando campos desconhecidos, duplicados ou
// com caixa diferente da especificada (a biblioteca padrão aceitaria "EventoId").
func strictDecode(raw []byte, limit int, v any) error {
	if err := checkJSONObject(raw, limit); err != nil {
		return err
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return validation("campo desconhecido ou de tipo inválido")
	}
	normalized, err := json.Marshal(v)
	if err != nil {
		return err
	}
	var original, expected any
	if json.Unmarshal(raw, &original) != nil || json.Unmarshal(normalized, &expected) != nil || !knownKeys(original, expected) {
		return validation("campo desconhecido ou de tipo inválido")
	}
	return nil
}

// knownKeys rejeita campos desconhecidos no objeto.
func knownKeys(original, expected any) bool {
	switch o := original.(type) {
	case map[string]any:
		e, ok := expected.(map[string]any)
		if !ok {
			return false
		}
		for k, v := range o {
			ev, found := e[k]
			if !found || !knownKeys(v, ev) {
				return false
			}
		}
	case []any:
		e, ok := expected.([]any)
		if !ok || len(e) != len(o) {
			return false
		}
		for i := range o {
			if !knownKeys(o[i], e[i]) {
				return false
			}
		}
	}
	return true
}

// parseEnvelope valida o envelope v1, exceto unidade cadastrada,
// que é conferida contra a localização assinada.
func parseEnvelope(raw string, now time.Time) (EventEnvelope, time.Time, error) {
	var env EventEnvelope
	if err := strictDecode([]byte(raw), maxEnvelopeBytes, &env); err != nil {
		return env, time.Time{}, err
	}
	if !validEventID(env.EventoID) {
		return env, time.Time{}, validation("eventoId inválido")
	}
	if !eventTypes[env.Tipo] {
		return env, time.Time{}, validation("tipo de evento inválido")
	}
	if env.Versao != 1 {
		return env, time.Time{}, validation("versão de evento não suportada")
	}
	if !sourcePattern.MatchString(env.SistemaOrigem) {
		return env, time.Time{}, validation("sistemaOrigem inválido")
	}
	when, ok := parseZonedTime(env.DataEvento)
	if !ok {
		return env, time.Time{}, validation("dataEvento deve ser RFC 3339 com fuso")
	}
	if when.After(now.Add(maxFutureEventAge)) {
		return env, time.Time{}, validation("dataEvento no futuro")
	}
	if !validLocationID(env.Unidade) {
		return env, time.Time{}, validation("unidade inválida")
	}
	if env.Referencias == nil {
		env.Referencias = []string{}
	}
	if len(env.Referencias) > 20 {
		return env, time.Time{}, validation("referências demais")
	}
	seen := map[string]bool{}
	for _, ref := range env.Referencias {
		if !validEventID(ref) || seen[ref] {
			return env, time.Time{}, validation("referência inválida ou repetida")
		}
		seen[ref] = true
	}
	if env.ResponsavelDeclarado != "" && !validText(env.ResponsavelDeclarado, 80) {
		return env, time.Time{}, validation("responsavelDeclarado inválido")
	}
	return env, when, nil
}

// eventTransient lê exatamente as chaves nucleo e payload e confere o SHA-256
// dos bytes recebidos com os hashes dos argumentos.
func eventTransient(ctx contractapi.TransactionContextInterface, payloadHash, nucleoHash string) ([]byte, []byte, error) {
	if !hashPattern.MatchString(payloadHash) || !hashPattern.MatchString(nucleoHash) {
		return nil, nil, validation("hash deve ter 64 caracteres hexadecimais minúsculos")
	}
	m, err := ctx.GetStub().GetTransient()
	if err != nil {
		return nil, nil, err
	}
	nucleo, payload := m["nucleo"], m["payload"]
	if len(m) != 2 || len(nucleo) == 0 || len(payload) == 0 {
		return nil, nil, validation("transient deve conter somente nucleo e payload")
	}
	if err = checkJSONObject(nucleo, maxNucleoBytes); err != nil {
		return nil, nil, err
	}
	if err = checkJSONObject(payload, maxPayloadBytes); err != nil {
		return nil, nil, err
	}
	if sha256Hex(nucleo) != nucleoHash || sha256Hex(payload) != payloadHash {
		return nil, nil, validation("hash divergente dos bytes recebidos")
	}
	return nucleo, payload, nil
}

// sha256Hex calcula o SHA-256 hexadecimal do conteúdo.
func sha256Hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// purchaseType indica os tipos da cadeia de compra.
func purchaseType(tipo string) bool {
	return tipo == tipoRequisicao || tipo == tipoProcesso || tipo == tipoEmpenho || tipo == tipoRecebimento
}

// restrictedEvent indica eventos visíveis só a canPurchase/canApprove/canFinanceRead.
// RECEBIMENTO fica visível: seu registro público só tem dados de estoque.
func restrictedEvent(rec EventRecord) bool {
	return rec.Tipo == tipoRequisicao || rec.Tipo == tipoProcesso || rec.Tipo == tipoEmpenho ||
		(rec.Tipo == tipoCorrecao && rec.Colecao == colFinance)
}

// canSeePurchases confere a permissão de consulta de compras.
func canSeePurchases(who Identity) bool { return who.Purchase || who.Approve || who.Finance }

// authorizeEventType aplica as regras que não dependem das referências.
// CORRECAO é autorizada depois de ler o evento corrigido.
func authorizeEventType(ctx contractapi.TransactionContextInterface, who Identity, env EventEnvelope) error {
	if env.Unidade != who.Location {
		return forbidden("unidade do evento difere da localização assinada")
	}
	if purchaseType(env.Tipo) {
		unit, err := registeredUnit(ctx, who.Location)
		if err != nil {
			return err
		}
		if who.MSPID != "Org1MSP" || unit.Type != "ALMOX" {
			return forbidden("cadeia de compra exige almoxarifado da Org1")
		}
	}
	allowed := map[string]bool{
		tipoRequisicao: who.Purchase, tipoProcesso: who.Purchase, tipoEmpenho: who.Approve,
		tipoRecebimento: who.Purchase, tipoEnvio: who.Stock, tipoConfirmacao: who.Stock,
		tipoDispensacao: who.Dispense, tipoPerda: who.Stock, tipoCorrecao: true,
	}[env.Tipo]
	if !allowed {
		return forbidden("capacidade insuficiente para o tipo de evento")
	}
	return nil
}

// loadReferences lê os eventos referenciados e confere cardinalidade e tipo.
func loadReferences(ctx contractapi.TransactionContextInterface, env EventEnvelope) ([]EventRecord, error) {
	refs := make([]EventRecord, 0, len(env.Referencias))
	for _, id := range env.Referencias {
		var rec EventRecord
		if err := read(ctx, "event:"+id, &rec); err != nil {
			if isNotFound(err) {
				return nil, referenceInvalid("evento referenciado inexistente")
			}
			return nil, err
		}
		refs = append(refs, rec)
	}
	rule := map[string]struct {
		min, max int
		tipo     string
	}{
		tipoRequisicao: {0, 0, ""}, tipoProcesso: {1, 20, tipoRequisicao}, tipoEmpenho: {1, 1, tipoProcesso},
		tipoRecebimento: {1, 1, tipoEmpenho}, tipoEnvio: {0, 1, ""}, tipoConfirmacao: {1, 1, tipoEnvio},
		tipoDispensacao: {0, 0, ""}, tipoPerda: {0, 1, ""}, tipoCorrecao: {1, 1, ""},
	}[env.Tipo]
	if len(refs) < rule.min || len(refs) > rule.max {
		return nil, referenceInvalid("quantidade de referências incompatível com o tipo")
	}
	for _, ref := range refs {
		if rule.tipo != "" && ref.Tipo != rule.tipo {
			return nil, referenceInvalid("tipo do evento referenciado incompatível")
		}
	}
	return refs, nil
}

// isNotFound identifica erros de registro ausente.
func isNotFound(err error) bool {
	return err != nil && strings.HasPrefix(err.Error(), "MEDLOG_NOT_FOUND:")
}
