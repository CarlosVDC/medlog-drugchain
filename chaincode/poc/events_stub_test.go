package main

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/hyperledger/fabric-chaincode-go/v2/shim"
	"github.com/hyperledger/fabric-protos-go-apiv2/ledger/queryresult"
	"github.com/hyperledger/fabric-protos-go-apiv2/peer"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// eventStub acrescenta ao dublê do catálogo: escrita só visível após commit
// (como no Fabric, uma transação não lê as próprias escritas e uma transação
// recusada não grava nada), dados privados por coleção e um avaliador mínimo
// de seletores CouchDB. Não simula endosso, MVCC, políticas nem índices.
type eventStub struct {
	*catalogStub
	private        map[string]map[string][]byte
	pending        map[string][]byte
	pendingPrivate map[string]map[string][]byte
	now            time.Time
	queries        []string
}

// newEventStub inicializa o ledger simulado de eventos.
func newEventStub(base *catalogStub) *eventStub {
	return &eventStub{catalogStub: base, private: map[string]map[string][]byte{}, pending: map[string][]byte{}, pendingPrivate: map[string]map[string][]byte{}, now: time.Date(2026, 9, 14, 12, 0, 0, 0, time.UTC)}
}

// GetTxTimestamp devolve a hora simulada da proposta.
func (s *eventStub) GetTxTimestamp() (*timestamppb.Timestamp, error) {
	return timestamppb.New(s.now), nil
}
// GetState lê o estado público simulado.
func (s *eventStub) GetState(k string) ([]byte, error) { return s.state[k], nil }
// PutState prepara a escrita pública da transação.
func (s *eventStub) PutState(k string, v []byte) error {
	s.pending[k] = append([]byte{}, v...)
	s.writes++
	return nil
}
// GetPrivateData lê uma coleção privada simulada.
func (s *eventStub) GetPrivateData(c, k string) ([]byte, error) { return s.private[c][k], nil }
// PutPrivateData prepara uma escrita privada.
func (s *eventStub) PutPrivateData(c, k string, v []byte) error {
	if s.pendingPrivate[c] == nil {
		s.pendingPrivate[c] = map[string][]byte{}
	}
	s.pendingPrivate[c][k] = append([]byte{}, v...)
	s.writes++
	return nil
}
// commit aplica as escritas pendentes ao estado simulado.
func (s *eventStub) commit() {
	for k, v := range s.pending {
		s.state[k] = v
	}
	for c, values := range s.pendingPrivate {
		if s.private[c] == nil {
			s.private[c] = map[string][]byte{}
		}
		for k, v := range values {
			s.private[c][k] = v
		}
	}
	s.rollback()
}
// rollback descarta as escritas da transação.
func (s *eventStub) rollback() {
	s.pending, s.pendingPrivate = map[string][]byte{}, map[string]map[string][]byte{}
}
// pendingWrites contabiliza as escritas ainda não confirmadas.
func (s *eventStub) pendingWrites() int {
	n := len(s.pending)
	for _, values := range s.pendingPrivate {
		n += len(values)
	}
	return n
}

// GetQueryResult executa o seletor sobre o estado simulado.
func (s *eventStub) GetQueryResult(query string) (shim.StateQueryIteratorInterface, error) {
	rows, err := s.evaluate(s.state, query)
	return &pageIterator{rows: rows}, err
}
// GetQueryResultWithPagination pagina os resultados do seletor simulado.
func (s *eventStub) GetQueryResultWithPagination(query string, size int32, bookmark string) (shim.StateQueryIteratorInterface, *peer.QueryResponseMetadata, error) {
	rows, err := s.evaluate(s.state, query)
	if err != nil {
		return nil, nil, err
	}
	offset := 0
	if bookmark != "" {
		if offset, err = strconv.Atoi(bookmark); err != nil {
			return nil, nil, err
		}
	}
	end := min(offset+int(size), len(rows))
	if offset > end {
		offset = end
	}
	page := rows[offset:end]
	return &pageIterator{rows: page}, &peer.QueryResponseMetadata{FetchedRecordsCount: int32(len(page)), Bookmark: strconv.Itoa(end)}, nil
}
// GetPrivateDataQueryResult aplica o seletor à coleção privada simulada.
func (s *eventStub) GetPrivateDataQueryResult(c, query string) (shim.StateQueryIteratorInterface, error) {
	rows, err := s.evaluate(s.private[c], query)
	return &pageIterator{rows: rows}, err
}

// evaluate aceita {selector, sort}; operadores: igualdade, $eq, $ne, $gt,
// $gte, $lt, $lte, $in, $nin, $elemMatch, $and, $or. Outras chaves falham.
func (s *eventStub) evaluate(source map[string][]byte, query string) ([]*queryresult.KV, error) {
	s.queries = append(s.queries, query)
	var q struct {
		Selector map[string]any      `json:"selector"`
		Sort     []map[string]string `json:"sort"`
		Limit    int                 `json:"limit"`
	}
	d := json.NewDecoder(strings.NewReader(query))
	d.DisallowUnknownFields()
	if err := d.Decode(&q); err != nil || q.Selector == nil {
		return nil, fmt.Errorf("consulta não suportada pelo dublê: %v", err)
	}
	type row struct {
		kv  *queryresult.KV
		doc any
	}
	rows := []row{}
	for k, v := range source {
		var doc any
		if json.Unmarshal(v, &doc) != nil {
			continue
		}
		ok, err := matchSelector(doc, q.Selector)
		if err != nil {
			return nil, err
		}
		if ok {
			rows = append(rows, row{&queryresult.KV{Key: k, Value: v}, doc})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		for _, field := range q.Sort {
			for name, dir := range field {
				c := compareJSON(lookupPath(rows[i].doc, name))(lookupPath(rows[j].doc, name))
				if c != 0 {
					return (c < 0) == (dir != "desc")
				}
			}
		}
		return rows[i].kv.Key < rows[j].kv.Key
	})
	out := make([]*queryresult.KV, len(rows))
	for i := range rows {
		out[i] = rows[i].kv
	}
	return out, nil
}

// lookupPath percorre o caminho de campos do documento.
func lookupPath(doc any, path string) (any, bool) {
	current := doc
	for _, part := range strings.Split(path, ".") {
		m, ok := current.(map[string]any)
		if !ok {
			return nil, false
		}
		if current, ok = m[part]; !ok {
			return nil, false
		}
	}
	return current, true
}

// compareJSON compara valores JSON para os filtros da consulta.
func compareJSON(a any, okA bool) func(any, bool) int {
	return func(b any, okB bool) int {
		switch {
		case !okA && !okB:
			return 0
		case !okA:
			return -1
		case !okB:
			return 1
		}
		if x, ok := a.(string); ok {
			if y, ok := b.(string); ok {
				return strings.Compare(x, y)
			}
		}
		if x, ok := a.(float64); ok {
			if y, ok := b.(float64); ok {
				switch {
				case x < y:
					return -1
				case x > y:
					return 1
				}
				return 0
			}
		}
		ja, _ := json.Marshal(a)
		jb, _ := json.Marshal(b)
		return strings.Compare(string(ja), string(jb))
	}
}

// matchSelector verifica se o documento satisfaz o seletor.
func matchSelector(doc any, selector map[string]any) (bool, error) {
	for key, cond := range selector {
		switch key {
		case "$and", "$or":
			list, ok := cond.([]any)
			if !ok {
				return false, fmt.Errorf("%s exige lista", key)
			}
			matchedAny := false
			for _, sub := range list {
				m, ok := sub.(map[string]any)
				if !ok {
					return false, fmt.Errorf("%s exige objetos", key)
				}
				matched, err := matchSelector(doc, m)
				if err != nil {
					return false, err
				}
				if key == "$and" && !matched {
					return false, nil
				}
				matchedAny = matchedAny || matched
			}
			if key == "$or" && !matchedAny {
				return false, nil
			}
		default:
			if strings.HasPrefix(key, "$") {
				return false, fmt.Errorf("operador não suportado: %s", key)
			}
			value, present := lookupPath(doc, key)
			matched, err := matchCondition(value, present, cond)
			if err != nil || !matched {
				return false, err
			}
		}
	}
	return true, nil
}

// matchCondition avalia a condição de filtro sobre um valor.
func matchCondition(value any, present bool, cond any) (bool, error) {
	ops, isMap := cond.(map[string]any)
	if !isMap || len(ops) == 0 || !strings.HasPrefix(firstKey(ops), "$") {
		return present && compareJSON(value, true)(cond, true) == 0, nil
	}
	for op, arg := range ops {
		var ok bool
		switch op {
		case "$eq":
			ok = present && compareJSON(value, true)(arg, true) == 0
		case "$ne":
			ok = !present || compareJSON(value, true)(arg, true) != 0
		case "$gt", "$gte", "$lt", "$lte":
			if !present {
				return false, nil
			}
			c := compareJSON(value, true)(arg, true)
			ok = map[string]bool{"$gt": c > 0, "$gte": c >= 0, "$lt": c < 0, "$lte": c <= 0}[op]
		case "$in", "$nin":
			list, isList := arg.([]any)
			if !isList {
				return false, fmt.Errorf("%s exige lista", op)
			}
			found := false
			for _, item := range list {
				found = found || (present && compareJSON(value, true)(item, true) == 0)
			}
			ok = found == (op == "$in")
		case "$elemMatch":
			list, isList := value.([]any)
			if !present || !isList {
				return false, nil
			}
			for _, item := range list {
				var matched bool
				var err error
				if sub, isSub := arg.(map[string]any); isSub && len(sub) > 0 && !strings.HasPrefix(firstKey(sub), "$") {
					matched, err = matchSelector(item, sub)
				} else {
					matched, err = matchCondition(item, true, arg)
				}
				if err != nil {
					return false, err
				}
				ok = ok || matched
			}
		default:
			return false, fmt.Errorf("operador não suportado: %s", op)
		}
		if !ok {
			return false, nil
		}
	}
	return true, nil
}

// firstKey obtém uma chave do objeto.
func firstKey(m map[string]any) string {
	for k := range m {
		return k
	}
	return ""
}
