package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// Trava a causa raiz do bug de 14/12/2026: XPath com termos demais é
// recusado pelo Windows e a coleta virava "0 eventos" em silêncio.
func TestEventQueries_DentroDoLimiteDeTermos(t *testing.T) {
	for _, q := range eventQueries {
		if n := q.xpathTerms(); n > maxXPathTerms {
			t.Errorf("%s: %d termos > %d", q.label(), n, maxXPathTerms)
		}
		if q.Max <= 0 {
			t.Errorf("%s: Max precisa ser > 0", q.label())
		}
		if len(q.IDs) == 0 {
			t.Errorf("%s: sem IDs", q.label())
		}
	}
}

func TestEventQueries_NaoLeCanalApplication(t *testing.T) {
	for _, q := range eventQueries {
		if q.Channel == "Application" {
			t.Errorf("%s: canal Application traz ID homônimo de qualquer app (ex: 1001 do WER virava BSOD)", q.label())
		}
	}
}

func TestEventQueries_TodoIDTemTraducao(t *testing.T) {
	for _, q := range eventQueries {
		for _, id := range q.IDs {
			if _, ok := eventTranslations[id]; !ok {
				t.Errorf("ID %d (%s) sem tradução", id, q.label())
			}
		}
	}
}

func TestEventQuery_XPath(t *testing.T) {
	tests := []struct {
		name string
		q    eventQuery
		want string
	}{
		{"sem provider", eventQuery{IDs: []int{129}},
			"*[System[(EventID=129)]]"},
		{"com provider", eventQuery{Provider: "disk", IDs: []int{7, 51}},
			"*[System[Provider[@Name='disk'] and (EventID=7 or EventID=51)]]"},
		{"excluindo provider", eventQuery{ExcludeProvider: "T", IDs: []int{129}},
			"*[System[Provider[@Name!='T'] and (EventID=129)]]"},
		{"com EventData", eventQuery{Provider: "P", IDs: []int{4624}, EventDataFilter: "Data[@Name='LogonType']='2'"},
			"*[System[Provider[@Name='P'] and (EventID=4624)] and EventData[Data[@Name='LogonType']='2']]"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := tt.q.xpath(); got != tt.want {
				t.Errorf("xpath()\n got  %s\n want %s", got, tt.want)
			}
		})
	}
}

// XML no formato real do wevtutil (namespace, Qualifiers no EventID, 7
// casas de fração, acentos em UTF-8).
const sampleWevtXML = `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Service Control Manager' Guid='{555908d1-a6d7-4695-8e1e-26931d2012f4}' EventSourceName='Service Control Manager'/><EventID Qualifiers='16384'>7036</EventID><Level>4</Level><TimeCreated SystemTime='2026-12-14T15:00:00.7083458Z'/></System><EventData><Data Name='param1'>Serviço de Políticas</Data><Data Name='param2'>em execução</Data></EventData></Event><Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Microsoft-Windows-Kernel-Power'/><EventID>41</EventID><Level>1</Level><TimeCreated SystemTime='2026-12-14T10:00:00.0000000Z'/></System><EventData><Data Name='BugcheckCode'>0</Data></EventData></Event>`

func TestParseWevtutilXML(t *testing.T) {
	t.Run("happy path: parse + tradução + nível", func(t *testing.T) {
		got, total, _, err := parseWevtutilXML([]byte(sampleWevtXML), time.Time{}, time.Time{}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if total != 2 || len(got) != 2 {
			t.Fatalf("total=%d len=%d, want 2/2", total, len(got))
		}
		if got[0].EventID != 7036 || got[0].Source != "Service Control Manager" || got[0].Level != "info" {
			t.Errorf("evento 0 = %+v", got[0])
		}
		if !strings.Contains(got[0].RawMessage, "Serviço de Políticas") {
			t.Errorf("acento perdido: %q", got[0].RawMessage)
		}
		if got[1].Level != "critical" || got[1].Translation != eventTranslations[41] {
			t.Errorf("evento 1 = %+v", got[1])
		}
	})

	t.Run("filtro estrito > since", func(t *testing.T) {
		since, _ := parseEventTime("2026-12-14T10:00:00.0000000Z") // igual ao evento 41
		got, total, sawOld, err := parseWevtutilXML([]byte(sampleWevtXML), since, time.Time{}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if total != 2 || len(got) != 1 || got[0].EventID != 7036 || !sawOld {
			t.Fatalf("total=%d sawOld=%v got=%+v, want só o 7036", total, sawOld, got)
		}
	})

	t.Run("teto until: evento depois fica pro próximo ciclo", func(t *testing.T) {
		until, _ := parseEventTime("2026-12-14T12:00:00Z")
		got, _, _, err := parseWevtutilXML([]byte(sampleWevtXML), time.Time{}, until, nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 || got[0].EventID != 41 {
			t.Fatalf("got=%+v, want só o 41 (7036 é 15:00 > until)", got)
		}
	})

	t.Run("whitelist de campos (LGPD)", func(t *testing.T) {
		xml := `<Event><System><Provider Name='Microsoft-Windows-Security-Auditing'/><EventID>4624</EventID><Level>0</Level><TimeCreated SystemTime='2026-12-14T12:00:00.1Z'/></System><EventData><Data Name='SubjectUserSid'>S-1-5-18</Data><Data Name='TargetUserName'>caixa01</Data><Data Name='LogonType'>2</Data><Data Name='LogonGuid'>{abc}</Data></EventData></Event>`
		got, _, _, err := parseWevtutilXML([]byte(xml), time.Time{}, time.Time{}, securityFields)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 {
			t.Fatalf("len=%d", len(got))
		}
		if got[0].RawMessage != "TargetUserName: caixa01 | LogonType: 2" {
			t.Errorf("rawMessage = %q", got[0].RawMessage)
		}
	})

	t.Run("saída vazia não é erro", func(t *testing.T) {
		got, total, _, err := parseWevtutilXML([]byte("  \r\n"), time.Time{}, time.Time{}, nil)
		if err != nil || total != 0 || len(got) != 0 {
			t.Fatalf("got=%v total=%d err=%v", got, total, err)
		}
	})

	t.Run("XML inválido é erro", func(t *testing.T) {
		if _, _, _, err := parseWevtutilXML([]byte("<Event><System>"), time.Time{}, time.Time{}, nil); err == nil {
			t.Fatal("esperava erro")
		}
	})

	t.Run("evento com hora ilegível é ignorado", func(t *testing.T) {
		xml := `<Event><System><Provider Name='x'/><EventID>12</EventID><TimeCreated SystemTime='lixo'/></System></Event>`
		got, total, _, err := parseWevtutilXML([]byte(xml), time.Time{}, time.Time{}, nil)
		if err != nil || total != 1 || len(got) != 0 {
			t.Fatalf("got=%v total=%d err=%v", got, total, err)
		}
	})
}

func withFakeWevtutil(t *testing.T, fn func(q eventQuery) ([]byte, error)) {
	t.Helper()
	orig := runWevtutilFn
	runWevtutilFn = fn
	t.Cleanup(func() { runWevtutilFn = orig })
}

func TestCollectWindowsEvents_FalhaParcialNaoDerrubaAsOutras(t *testing.T) {
	withFakeWevtutil(t, func(q eventQuery) ([]byte, error) {
		if q.Channel == "Security" {
			return nil, errors.New("acesso negado")
		}
		if q.Provider == "Microsoft-Windows-Kernel-Power" {
			return []byte(`<Event><System><Provider Name='Microsoft-Windows-Kernel-Power'/><EventID>41</EventID><Level>1</Level><TimeCreated SystemTime='2026-12-14T10:00:00Z'/></System></Event>`), nil
		}
		return nil, nil
	})
	got, err := collectWindowsEvents(time.Time{}, time.Time{})
	if err != nil {
		t.Fatalf("falha parcial não deveria virar erro: %v", err)
	}
	if len(got) != 1 || got[0].EventID != 41 {
		t.Fatalf("got=%+v", got)
	}
}

func TestCollectWindowsEvents_TodasFalhamEErro(t *testing.T) {
	withFakeWevtutil(t, func(q eventQuery) ([]byte, error) {
		return nil, errors.New("exit status 15001")
	})
	if _, err := collectWindowsEvents(time.Time{}, time.Time{}); err == nil {
		t.Fatal("todas falharam: esperava erro (o bug antigo devolvia 0 eventos sem erro)")
	}
}

func TestCollectWindowsEvents_OrdemCronologica(t *testing.T) {
	withFakeWevtutil(t, func(q eventQuery) ([]byte, error) {
		switch q.Provider {
		case "Microsoft-Windows-Kernel-Power":
			return []byte(`<Event><System><Provider Name='p'/><EventID>41</EventID><TimeCreated SystemTime='2026-12-14T12:00:00Z'/></System></Event>`), nil
		case "EventLog":
			return []byte(`<Event><System><Provider Name='p'/><EventID>6005</EventID><TimeCreated SystemTime='2026-12-14T11:00:00Z'/></System></Event>`), nil
		}
		return nil, nil
	})
	got, err := collectWindowsEvents(time.Time{}, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].EventID != 6005 || got[1].EventID != 41 {
		t.Fatalf("got=%+v", got)
	}
}

func TestEffectiveSince(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	tests := []struct {
		name   string
		cursor time.Time
		want   time.Time
	}{
		{"vazio → 24h", time.Time{}, now.Add(-24 * time.Hour)},
		{"no futuro → 24h", now.Add(time.Hour), now.Add(-24 * time.Hour)},
		{"muito antigo → 7d", now.Add(-30 * 24 * time.Hour), now.Add(-7 * 24 * time.Hour)},
		{"normal → ele mesmo", now.Add(-time.Hour), now.Add(-time.Hour)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := effectiveSince(tt.cursor, now); !got.Equal(tt.want) {
				t.Errorf("got %v want %v", got, tt.want)
			}
		})
	}
}

func TestParseCursor(t *testing.T) {
	if !parseCursor("").IsZero() || !parseCursor("lixo").IsZero() {
		t.Fatal("vazio/ilegível deveria ser zero")
	}
	want := time.Date(2026, 12, 14, 15, 0, 0, 708345800, time.UTC)
	if got := parseCursor("2026-12-14T15:00:00.7083458Z"); !got.Equal(want) {
		t.Fatalf("got %v", got)
	}
}

func TestRunWinEventsCycle(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	cursor := now.Add(-time.Hour)
	until := now.Add(-winEventsSafetyLag)
	ok := func([]WinEvent) error { return nil }

	t.Run("happy path: janela (cursor, agora-margem] e cursor vai pro fim dela", func(t *testing.T) {
		var gotSince, gotUntil time.Time
		var sent []WinEvent
		next, err := runWinEventsCycle(cursor, now,
			func(since, u time.Time) ([]WinEvent, error) {
				gotSince, gotUntil = since, u
				return []WinEvent{{EventID: 41, EventTime: "2026-12-14T11:30:00.5000000Z"}}, nil
			},
			func(e []WinEvent) error { sent = e; return nil })
		if err != nil {
			t.Fatal(err)
		}
		if !gotSince.Equal(cursor) || !gotUntil.Equal(until) {
			t.Errorf("janela (%v, %v], want (%v, %v]", gotSince, gotUntil, cursor, until)
		}
		if len(sent) != 1 {
			t.Errorf("sent=%d", len(sent))
		}
		if !next.Equal(until) {
			t.Errorf("next=%v want %v", next, until)
		}
	})

	t.Run("janelas contíguas: próximo ciclo começa onde o anterior terminou", func(t *testing.T) {
		next, _ := runWinEventsCycle(cursor, now, func(time.Time, time.Time) ([]WinEvent, error) { return nil, nil }, ok)
		var gotSince time.Time
		_, _ = runWinEventsCycle(next, now.Add(time.Hour),
			func(since, _ time.Time) ([]WinEvent, error) { gotSince = since; return nil, nil }, ok)
		if !gotSince.Equal(next) {
			t.Errorf("since=%v want %v", gotSince, next)
		}
	})

	t.Run("falha na coleta: cursor não avança", func(t *testing.T) {
		next, err := runWinEventsCycle(cursor, now,
			func(time.Time, time.Time) ([]WinEvent, error) { return nil, errors.New("boom") }, ok)
		if err == nil || !next.Equal(cursor) {
			t.Fatalf("next=%v err=%v", next, err)
		}
	})

	t.Run("falha no envio: cursor não avança", func(t *testing.T) {
		next, err := runWinEventsCycle(cursor, now,
			func(time.Time, time.Time) ([]WinEvent, error) {
				return []WinEvent{{EventID: 41, EventTime: "2026-12-14T11:30:00Z"}}, nil
			},
			func([]WinEvent) error { return errWinEventsRejected })
		if !errors.Is(err, errWinEventsRejected) || !next.Equal(cursor) {
			t.Fatalf("next=%v err=%v", next, err)
		}
	})

	t.Run("cursor vazio: busca 24h", func(t *testing.T) {
		var gotSince time.Time
		next, err := runWinEventsCycle(time.Time{}, now,
			func(since, _ time.Time) ([]WinEvent, error) { gotSince = since; return nil, nil }, ok)
		if err != nil {
			t.Fatal(err)
		}
		if !gotSince.Equal(now.Add(-24 * time.Hour)) || !next.Equal(until) {
			t.Errorf("since=%v next=%v", gotSince, next)
		}
	})

	t.Run("janela vazia (cursor já no fim): não coleta nem anda pra trás", func(t *testing.T) {
		called := false
		c := now.Add(-30 * time.Second) // depois de until
		next, err := runWinEventsCycle(c, now,
			func(time.Time, time.Time) ([]WinEvent, error) { called = true; return nil, nil }, ok)
		if err != nil || called || !next.Equal(c) {
			t.Fatalf("called=%v next=%v err=%v", called, next, err)
		}
	})
}

func TestEventQueries_4625SemUsuario(t *testing.T) {
	for _, q := range eventQueries {
		for _, id := range q.IDs {
			if id != 4625 {
				continue
			}
			for _, f := range q.Fields {
				if f == "TargetUserName" {
					t.Fatal("4625 não pode mandar TargetUserName (senha digitada no campo de usuário)")
				}
			}
			if len(q.Fields) == 0 {
				t.Fatal("4625 precisa de whitelist de campos")
			}
		}
	}
}

func TestWinEventsStartJitter(t *testing.T) {
	for i := 0; i < 100; i++ {
		if d := winEventsStartJitter(); d < 0 || d >= 10*time.Minute {
			t.Fatalf("jitter fora de [0,10min): %v", d)
		}
	}
}
func TestDecodeUTF16LE(t *testing.T) {
	// BOM + "<ç>" em UTF-16LE + byte ímpar sobrando
	in := []byte{0xFF, 0xFE, '<', 0, 0xE7, 0, '>', 0, 0x41}
	if got := string(decodeUTF16LE(in)); got != "<ç>" {
		t.Fatalf("got %q", got)
	}
	if got := decodeUTF16LE(nil); len(got) != 0 {
		t.Fatalf("nil → %q", got)
	}
}
