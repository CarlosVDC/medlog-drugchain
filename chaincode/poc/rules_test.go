package main

import "testing"

// TestConsumeConservesAndRejectsDoubleSpend verifica a conservação do saldo e a recusa de consumo duplicado.
func TestConsumeConservesAndRejectsDoubleSpend(t *testing.T) {
	a := []Allocation{{"e", "parent", 0, 300}}
	w := []Allocation{{"e", "parent", 50, 170}}
	left, e := consume(a, w)
	if e != nil || quantity(left) != 180 {
		t.Fatalf("bad conservation %v %v", left, e)
	}
	if _, e = consume(left, w); e == nil {
		t.Fatal("double consumption accepted")
	}
	if _, e = consume(a, []Allocation{{"e", "wrong-parent", 50, 170}}); e == nil {
		t.Fatal("wrong provenance accepted")
	}
	if len(a) != 1 || a[0].End != 300 {
		t.Fatal("input mutated")
	}
}
// TestRoundingConservesAcrossPartitions confere a soma dos custos após particionar intervalos.
func TestRoundingConservesAcrossPartitions(t *testing.T) {
	for total := int64(1); total < 105; total++ {
		for q := int64(1); q < 80; q++ {
			var sum int64
			for i := int64(0); i < q; i++ {
				sum += intervalCost(total, q, i, i+1)
			}
			if sum != total {
				t.Fatalf("lost cents %d/%d", total, q)
			}
		}
	}
}
// TestOverlappingRequestedIntervalsRejected testa a recusa de intervalos sobrepostos.
func TestOverlappingRequestedIntervalsRejected(t *testing.T) {
	_, e := consume([]Allocation{{"e", "", 0, 100}}, []Allocation{{"e", "", 0, 60}, {"e", "", 50, 80}})
	if e == nil {
		t.Fatal("overlap accepted")
	}
}
// TestTraceIntersectionExcludesUnrelatedEntry verifica que o rastreio exclui entradas sem interseção.
func TestTraceIntersectionExcludesUnrelatedEntry(t *testing.T) {
	p := []Allocation{{"e1", "m1", 0, 100}, {"e2", "m2", 0, 100}}
	got := intersect(p, Allocation{"e1", "combined", 5, 10})
	if len(got) != 1 || got[0].EntryID != "e1" || got[0].Start != 5 || got[0].End != 10 || got[0].ParentMovementID != "m1" {
		t.Fatalf("wrong path %+v", got)
	}
}
// TestBusinessDayUTCMinusThree confere a virada de dia em UTC−3.
func TestBusinessDayUTCMinusThree(t *testing.T) {
	if businessDay(1789268399) != "2026-09-12" || businessDay(1789268400) != "2026-09-13" {
		t.Fatalf("timezone boundary failed: %s %s", businessDay(1789268399), businessDay(1789268400))
	}
}
