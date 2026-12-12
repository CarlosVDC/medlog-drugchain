package main

import (
	"fmt"
	"math/big"
	"regexp"
	"time"
)

var idPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

// validID confere o formato do identificador.
func validID(s string) error {
	if !idPattern.MatchString(s) {
		return validation("ID must be opaque 128-bit hexadecimal")
	}
	return nil
}

// quantity soma as quantidades dos intervalos alocados.
func quantity(a []Allocation) int64 {
	var q int64
	for _, x := range a {
		q += x.End - x.Start
	}
	return q
}

// consume remove os intervalos solicitados e impede que sejam consumidos novamente.
func consume(available, wanted []Allocation) ([]Allocation, error) {
	out := append([]Allocation{}, available...)
	if len(wanted) == 0 {
		return nil, fmt.Errorf("allocations required")
	}
	for _, w := range wanted {
		if w.Start < 0 || w.End <= w.Start {
			return nil, fmt.Errorf("invalid allocation")
		}
		found := -1
		for i, a := range out {
			if a.EntryID == w.EntryID && a.ParentMovementID == w.ParentMovementID && a.Start <= w.Start && a.End >= w.End {
				found = i
				break
			}
		}
		if found < 0 {
			return nil, fmt.Errorf("allocation unavailable")
		}
		a := out[found]
		next := append([]Allocation{}, out[:found]...)
		if a.Start < w.Start {
			x := a
			x.End = w.Start
			next = append(next, x)
		}
		if w.End < a.End {
			x := a
			x.Start = w.End
			next = append(next, x)
		}
		next = append(next, out[found+1:]...)
		out = next
	}
	return out, nil
}

// businessDay determina a data de referência em UTC−3.
func businessDay(seconds int64) string {
	return time.Unix(seconds, 0).In(time.FixedZone("UTC-03", -3*60*60)).Format("2006-01-02")
}

// intersect calcula a parte comum dos intervalos.
func intersect(parent []Allocation, child Allocation) []Allocation {
	out := []Allocation{}
	for _, a := range parent {
		if a.EntryID != child.EntryID {
			continue
		}
		start := max(a.Start, child.Start)
		end := min(a.End, child.End)
		if start < end {
			a.Start = start
			a.End = end
			out = append(out, a)
		}
	}
	return out
}

// intervalCost subtrai os custos acumulados truncados nos dois extremos do intervalo.
func intervalCost(total, q, start, end int64) int64 {
	a := new(big.Int).Mul(big.NewInt(total), big.NewInt(end))
	a.Quo(a, big.NewInt(q))
	b := new(big.Int).Mul(big.NewInt(total), big.NewInt(start))
	b.Quo(b, big.NewInt(q))
	return a.Sub(a, b).Int64()
}
