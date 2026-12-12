package main

import (
	"encoding/json"
	"io"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var locationPattern = regexp.MustCompile(`^[A-Z][A-Z0-9-]{1,31}$`)

// validLocationID confere o formato da localização.
func validLocationID(id string) bool { return locationPattern.MatchString(id) }

// textObject exige um objeto plano de textos e rejeita campos repetidos ou desconhecidos.
func textObject(raw string, limits map[string]int) (map[string]string, error) {
	if len(raw) > 4096 || !utf8.ValidString(raw) {
		return nil, validation("invalid catalog payload size or encoding")
	}
	d := json.NewDecoder(strings.NewReader(raw))
	token, err := d.Token()
	if err != nil || token != json.Delim('{') {
		return nil, validation("catalog object required")
	}
	values := make(map[string]string)
	for d.More() {
		keyToken, e := d.Token()
		key, ok := keyToken.(string)
		maxLength, allowed := limits[key]
		if e != nil || !ok || !allowed {
			return nil, validation("unknown catalog field")
		}
		if _, duplicate := values[key]; duplicate {
			return nil, validation("duplicate catalog field")
		}
		valueToken, e := d.Token()
		value, ok := valueToken.(string)
		if e != nil || !ok {
			return nil, validation("catalog fields must be text")
		}
		value = strings.TrimSpace(value)
		if value == "" || utf8.RuneCountInString(value) > maxLength {
			return nil, validation("invalid catalog field length")
		}
		for _, ch := range value {
			if unicode.IsControl(ch) {
				return nil, validation("control character in catalog field")
			}
		}
		values[key] = value
	}
	if _, err = d.Token(); err != nil {
		return nil, validation("invalid catalog object")
	}
	if _, err = d.Token(); err != io.EOF {
		return nil, validation("extra catalog payload")
	}
	if len(values) != len(limits) {
		return nil, validation("missing catalog field")
	}
	return values, nil
}

// medicationInput valida os dados de cadastro do medicamento.
func medicationInput(raw string) (MedicationInput, error) {
	fields, err := textObject(raw, map[string]int{"name": 160, "activeIngredient": 160, "strength": 80, "dosageForm": 80, "unit": 40})
	if err != nil {
		return MedicationInput{}, err
	}
	return MedicationInput{fields["name"], fields["activeIngredient"], fields["strength"], fields["dosageForm"], fields["unit"]}, nil
}

// unitInput valida os dados de cadastro da unidade.
func unitInput(raw string) (UnitInput, error) {
	fields, err := textObject(raw, map[string]int{"name": 160, "type": 5, "mspId": 32})
	if err != nil {
		return UnitInput{}, err
	}
	in := UnitInput{fields["name"], fields["type"], fields["mspId"]}
	if (in.Type != "ALMOX" && in.Type != "UBS") ||
		(in.Type == "ALMOX" && in.MSPID != "Org1MSP") || (in.Type == "UBS" && in.MSPID != "Org2MSP") {
		return UnitInput{}, validation("unit type and organization do not match")
	}
	return in, nil
}
