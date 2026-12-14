//go:build windows

package main

import (
	"strings"
	"testing"
	"time"
)

// Roda cada eventQuery contra o wevtutil.exe REAL da máquina de teste.
// É o teste que teria pegado o bug de 14/12/2026 (31 IDs numa consulta =
// "A consulta especificada é inválida", exit 15001) — teste só de parser
// com XML fixo não pega XPath que o Windows recusa.
func TestEventQueries_WevtutilRealAceitaTodas(t *testing.T) {
	since := time.Now().Add(-30 * 24 * time.Hour)
	for _, q := range eventQueries {
		q := q
		t.Run(q.label(), func(t *testing.T) {
			out, err := runWevtutil(q)
			if err != nil {
				msg := err.Error()
				// Security sem admin e canal opcional ausente não são bug da consulta.
				if q.Channel == "Security" && (strings.Contains(msg, "exit status 5") || strings.Contains(strings.ToLower(msg), "acesso negado") || strings.Contains(strings.ToLower(msg), "access is denied")) {
					// Sem admin não dá pra ler o Security, mas a SINTAXE do
					// XPath é validada igual em qualquer canal — roda a mesma
					// consulta contra o System (vem vazia, mas exit 0 = aceita).
					qs := q
					qs.Channel = "System"
					if _, errSyntax := runWevtutil(qs); errSyntax != nil {
						t.Fatalf("XPath do Security recusado (validado via System): %v\nxpath: %s", errSyntax, q.xpath())
					}
					t.Skipf("sem permissão pro log Security (sintaxe OK via System): %v", err)
				}
				if strings.Contains(msg, "exit status 15007") {
					t.Skipf("canal inexistente nesta máquina: %v", err)
				}
				t.Fatalf("wevtutil recusou a consulta: %v\nxpath: %s", err, q.xpath())
			}
			events, total, _, err := parseWevtutilXML(out, since, time.Time{}, q.Fields)
			if err != nil {
				t.Fatalf("parse falhou (encoding?): %v", err)
			}
			if total > q.Max {
				t.Errorf("total=%d > Max=%d (/c: ignorado?)", total, q.Max)
			}
			for _, e := range events {
				if q.Provider != "" && e.Source != q.Provider {
					t.Errorf("provider %q != %q", e.Source, q.Provider)
				}
			}
			t.Logf("%d eventos no total, %d nos últimos 30 dias", total, len(events))
		})
	}
}

// /rd:true tem que trazer os MAIS RECENTES — sem ele o /c: pegava os mais
// antigos do log e o filtro de tempo descartava tudo.
func TestRunWevtutil_MaisRecentesPrimeiro(t *testing.T) {
	q := eventQuery{Channel: "System", Provider: "EventLog", IDs: []int{6005, 6006, 6013}, Max: 5}
	out, err := runWevtutil(q)
	if err != nil {
		t.Fatalf("wevtutil: %v", err)
	}
	events, _, _, err := parseWevtutilXML(out, time.Time{}, time.Time{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) < 2 {
		t.Skip("poucos eventos do EventLog nesta máquina")
	}
	if events[0].EventTime < events[len(events)-1].EventTime {
		t.Errorf("ordem crescente — /rd:true não aplicado: %s ... %s", events[0].EventTime, events[len(events)-1].EventTime)
	}
}
