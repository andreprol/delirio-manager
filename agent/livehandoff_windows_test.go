package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

func alive(v bool) func() bool { return func() bool { return v } }

func handoffMsg(sid string) pipeMessage {
	return pipeMessage{Type: "start-live-session", RequestID: "r-" + sid, SessionID: sid, Mode: "normal", CompanionToken: "tok-" + sid}
}

func TestLiveHandoffStateTick(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 20, 0, 0, 0, time.UTC)

	t.Run("companion vivo: nada é tentado", func(t *testing.T) {
		var h liveHandoffState
		h.track(handoffMsg("s1"), t0)
		h.tick(alive(true), t0, func(pipeMessage, func() bool) error { t.Fatal("não podia tentar troca com companion vivo"); return nil })
	})

	t.Run("companion morreu: troca com mesmo id e token, uma vez só", func(t *testing.T) {
		var h liveHandoffState
		h.track(handoffMsg("s1"), t0)
		var got []pipeMessage
		try := func(m pipeMessage, _ func() bool) error { got = append(got, m); return nil }
		h.tick(alive(false), t0, try)
		h.tick(alive(false), t0.Add(liveHandoffTick), try)
		if len(got) != 1 {
			t.Fatalf("tentativas = %d, want 1", len(got))
		}
		if got[0].SessionID != "s1" || got[0].CompanionToken != "tok-s1" || got[0].Mode != "normal" {
			t.Errorf("mensagem da troca = %+v", got[0])
		}
	})

	t.Run("recusada (desktop do usuário): tenta até o prazo e desiste", func(t *testing.T) {
		var h liveHandoffState
		h.track(handoffMsg("s1"), t0)
		calls := 0
		refuse := func(pipeMessage, func() bool) error { calls++; return errors.New("desktop ativa é \"Default\"") }
		h.tick(alive(false), t0, refuse)
		h.tick(alive(false), t0.Add(5*time.Second), refuse)
		h.tick(alive(false), t0.Add(liveHandoffWindow), refuse)
		h.tick(alive(false), t0.Add(liveHandoffWindow+time.Second), refuse)
		if calls != 3 {
			t.Errorf("tentativas = %d, want 3 (a do prazo é a última)", calls)
		}
		if len(h.pending) != 0 || len(h.sessions) != 0 {
			t.Errorf("estado não limpo depois de desistir: pending=%d sessions=%d", len(h.pending), len(h.sessions))
		}
	})

	t.Run("dashboard encerrou antes da morte: sem troca", func(t *testing.T) {
		var h liveHandoffState
		h.track(handoffMsg("s1"), t0)
		h.untrack("s1")
		h.tick(alive(false), t0, func(pipeMessage, func() bool) error { t.Fatal("sessão encerrada não pode ir pro SYSTEM"); return nil })
	})

	t.Run("dashboard encerrou com troca pendente: para de tentar", func(t *testing.T) {
		var h liveHandoffState
		h.track(handoffMsg("s1"), t0)
		calls := 0
		h.tick(alive(false), t0, func(pipeMessage, func() bool) error { calls++; return errors.New("ainda não") })
		h.untrack("s1")
		h.tick(alive(false), t0.Add(time.Second), func(pipeMessage, func() bool) error { calls++; return nil })
		if calls != 1 {
			t.Errorf("tentativas = %d, want 1", calls)
		}
	})

	t.Run("untrack durante a tentativa não ressuscita a pendência", func(t *testing.T) {
		var h liveHandoffState
		h.track(handoffMsg("s1"), t0)
		h.tick(alive(false), t0, func(pipeMessage, func() bool) error { h.untrack("s1"); return errors.New("falhou") })
		if len(h.pending) != 0 {
			t.Errorf("pending = %d, want 0", len(h.pending))
		}
	})

	t.Run("sessão nova depois da morte fica registrada, não é trocada", func(t *testing.T) {
		var h liveHandoffState
		h.tick(alive(false), t0, func(pipeMessage, func() bool) error { t.Fatal("nada registrado"); return nil })
		h.track(handoffMsg("s2"), t0)
		h.tick(alive(true), t0.Add(time.Second), func(pipeMessage, func() bool) error { t.Fatal("companion novo vivo"); return nil })
		if _, ok := h.sessions["s2"]; !ok {
			t.Error("s2 deveria continuar registrada")
		}
	})
}

func TestSystemCompanionHandoffSkipsLoggedUserCheckAndRequiresWinlogon(t *testing.T) {
	m := mockSystemCompanion(t)
	m.userOn = true // no logoff/reinício o usuário ainda consta como logado
	var s systemCompanionState
	s.sessions = map[string]struct{}{}

	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err != nil {
		t.Fatalf("troca falhou: %v", err)
	}
	if m.launches != 1 || len(m.sent) != 1 {
		t.Fatalf("launches=%d sent=%d, want 1/1", m.launches, len(m.sent))
	}
	got := m.sent[0].msg
	if !got.RequireWinlogon {
		t.Error("troca tem que ir com RequireWinlogon")
	}
	if got.SessionID != "s1" || got.CompanionToken != "tok-s1" {
		t.Errorf("mensagem = %+v", got)
	}
	if !s.owns("s1") {
		t.Error("SYSTEM deveria ser dono da sessão depois da troca (stop vai pra ele)")
	}

	// startLiveSession comum continua recusando com usuário logado.
	if err := s.startLiveSession(handoffMsg("s2")); err == nil {
		t.Error("start comum com usuário logado deveria ser recusado")
	}
}

func TestSystemCompanionHandoffRefusedKeepsProcess(t *testing.T) {
	m := mockSystemCompanion(t)
	m.respError = "troca de sessão recusada: desktop ativa é \"Default\", não Winlogon"
	var s systemCompanionState
	s.sessions = map[string]struct{}{}

	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err == nil || !strings.Contains(err.Error(), "Winlogon") {
		t.Fatalf("err = %v, want recusa por Winlogon", err)
	}
	if m.kills != 0 {
		t.Errorf("kills = %d, want 0 (retentativa a cada 0,5s não pode relançar processo)", m.kills)
	}
	if s.owns("s1") {
		t.Error("sessão recusada não pode ficar registrada no SYSTEM")
	}
	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err == nil {
		t.Fatal("segunda tentativa também deveria ser recusada")
	}
	if m.launches != 1 {
		t.Errorf("launches = %d, want 1 (reusa o processo)", m.launches)
	}
}

func TestCompanionStartLiveSessionRequireWinlogon(t *testing.T) {
	setSystemModeForTest(t, true)
	origStart, origReq := startLiveSessionFn, requireWinlogonDesktopFn
	t.Cleanup(func() { startLiveSessionFn, requireWinlogonDesktopFn = origStart, origReq })
	started := 0
	startLiveSessionFn = func(string, string, string, string, bool) bool { started++; return true }

	desktop := "Default"
	shuttingDown := true
	origName, origShut, origMark := activeDesktopNameFn, sessionShuttingDownFn, markLiveSessionWinlogonOnlyFn
	t.Cleanup(func() {
		activeDesktopNameFn, sessionShuttingDownFn, markLiveSessionWinlogonOnlyFn = origName, origShut, origMark
	})
	sessionShuttingDownFn = func() bool { return shuttingDown }
	var marked []string
	markLiveSessionWinlogonOnlyFn = func(sid string) { marked = append(marked, sid) }
	origActive := isLiveSessionActiveFn
	t.Cleanup(func() { isLiveSessionActiveFn = origActive })
	isLiveSessionActiveFn = func(string) bool { return false } // vigia sai na hora
	activeDesktopNameFn = func() (string, error) { return desktop, nil }

	cfg := &Config{ServerURL: "https://real.test"}
	msg := pipeMessage{Type: "start-live-session", RequestID: "r1", SessionID: "s1", RequireWinlogon: true}

	if resp := handleCompanionPipeMessage(msg, cfg); resp.Error == "" || started != 0 {
		t.Fatalf("desktop Default: resp=%+v started=%d, want recusa", resp, started)
	}

	activeDesktopNameFn = func() (string, error) { return "", errors.New("acesso negado") }
	if resp := handleCompanionPipeMessage(msg, cfg); resp.Error == "" || started != 0 {
		t.Fatalf("erro lendo desktop: resp=%+v started=%d, want recusa", resp, started)
	}

	activeDesktopNameFn = func() (string, error) { return desktop, nil }
	desktop = "winlogon" // nome comparado sem diferenciar maiúsculas
	shuttingDown = false // tela de bloqueio/UAC/Ctrl+Alt+Del: Winlogon sem desligamento
	if resp := handleCompanionPipeMessage(msg, cfg); resp.Error == "" || started != 0 {
		t.Fatalf("Winlogon sem SM_SHUTTINGDOWN: resp=%+v started=%d, want recusa", resp, started)
	}

	shuttingDown = true
	if resp := handleCompanionPipeMessage(msg, cfg); resp.Error != "" || started != 1 {
		t.Fatalf("Winlogon saindo/reiniciando: resp=%+v started=%d, want aceita", resp, started)
	}
	if len(marked) != 1 || marked[0] != "s1" {
		t.Errorf("sessão trocada não foi marcada winlogonOnly: %v", marked)
	}

	// Sem RequireWinlogon (tela de login normal) não consulta a desktop.
	desktop = "Default"
	msg.RequireWinlogon = false
	msg.SessionID = "s2"
	if resp := handleCompanionPipeMessage(msg, cfg); resp.Error != "" || started != 2 {
		t.Fatalf("sem RequireWinlogon: resp=%+v started=%d", resp, started)
	}
	if len(marked) != 1 {
		t.Errorf("sessão comum não pode ser marcada winlogonOnly: %v", marked)
	}
}

func TestHandleStartLiveSessionTracksForHandoffOnlyWithFlag(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	withFakeLiveCompanion(t)
	orig := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = orig })
	sendPipeRequestFn = func(msg pipeMessage, _ time.Duration) (pipeMessage, error) {
		return pipeMessage{RequestID: msg.RequestID}, nil
	}
	start := Command{ID: "c1", Type: "start-live-session", Params: json.RawMessage(`{"sessionId":"s1","mode":"normal","companionToken":"tok"}`)}

	a := newTestAgent("https://exemplo.test")
	if _, err := a.handleStartLiveSession(start); err != nil {
		t.Fatal(err)
	}
	if len(a.liveHandoff.sessions) != 0 {
		t.Error("flag desligada: nada pode ser registrado pra troca")
	}

	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	b := newTestAgent("https://exemplo.test")
	if _, err := b.handleStartLiveSession(start); err != nil {
		t.Fatal(err)
	}
	if got := b.liveHandoff.sessions["s1"].msg; got.CompanionToken != "tok" || got.Mode != "normal" {
		t.Errorf("registro = %+v", got)
	}

	stop := Command{ID: "c2", Type: "stop-live-session", Params: json.RawMessage(`{"sessionId":"s1"}`)}
	if _, err := b.handleStopLiveSession(stop); err != nil {
		t.Fatal(err)
	}
	if len(b.liveHandoff.sessions) != 0 {
		t.Error("stop tem que tirar a sessão do registro de troca")
	}
}

func TestHandleStartLiveSessionPipeFailureNotTracked(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	withFakeLiveCompanion(t)
	orig := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = orig })
	sendPipeRequestFn = func(pipeMessage, time.Duration) (pipeMessage, error) { return pipeMessage{}, errors.New("pipe fora") }

	a := newTestAgent("https://exemplo.test")
	start := Command{ID: "c1", Type: "start-live-session", Params: json.RawMessage(`{"sessionId":"s1"}`)}
	if _, err := a.handleStartLiveSession(start); err == nil {
		t.Fatal("esperava erro")
	}
	if len(a.liveHandoff.sessions) != 0 {
		t.Error("sessão que não abriu não pode ser registrada")
	}
}

func TestLiveHandoffLoopStopsWithAgent(t *testing.T) {
	a := newTestAgent("https://exemplo.test")
	a.stopCh = make(chan struct{})
	done := make(chan struct{})
	go func() { a.liveHandoffLoop(); close(done) }()
	close(a.stopCh)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("liveHandoffLoop não parou com stopCh")
	}
}

func TestLiveHandoffDropsStaleEntries(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 20, 0, 0, 0, time.UTC)
	var h liveHandoffState
	h.track(handoffMsg("velha"), t0)
	h.track(handoffMsg("nova"), t0.Add(liveHandoffMaxAge))
	var got []string
	h.tick(alive(false), t0.Add(liveHandoffMaxAge+time.Minute), func(m pipeMessage, _ func() bool) error {
		got = append(got, m.SessionID)
		return nil
	})
	if len(got) != 1 || got[0] != "nova" {
		t.Errorf("trocadas = %v, want só [nova]", got)
	}
}

func TestLiveHandoffAliveEvaluatedOnlyWithSessions(t *testing.T) {
	var h liveHandoffState
	h.tick(func() bool { t.Fatal("sem sessão registrada não precisa consultar o companion"); return true },
		time.Now(), func(pipeMessage, func() bool) error { return nil })
}

// Stop da 2ª sessão chega enquanto a troca da 1ª segura o companion SYSTEM:
// a 2ª nunca pode abrir no SYSTEM depois do stop.
func TestLiveHandoffStopDuringOtherHandoffCancels(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	s.sessions = map[string]struct{}{}
	t0 := time.Now()
	var h liveHandoffState
	h.track(handoffMsg("s1"), t0)
	h.track(handoffMsg("s2"), t0)

	try := func(msg pipeMessage, still func() bool) error {
		if len(m.sent) == 0 {
			// 1ª troca em andamento: o stop da outra sessão chega agora.
			other := "s2"
			if msg.SessionID == "s2" {
				other = "s1"
			}
			h.untrack(other)
		}
		return s.handoffLiveSession(msg, still)
	}
	h.tick(alive(false), t0, try)

	if len(m.sent) != 1 {
		t.Fatalf("enviadas ao SYSTEM = %d, want 1 (a cancelada não pode ir)", len(m.sent))
	}
	if len(s.sessions) != 1 {
		t.Errorf("sessões no SYSTEM = %d, want 1", len(s.sessions))
	}
	if len(h.pending) != 0 {
		t.Errorf("pending = %d, want 0", len(h.pending))
	}
}

func TestSystemCompanionHandoffCancelledDoesNotLaunch(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	s.sessions = map[string]struct{}{}
	err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return false })
	if !errors.Is(err, errLiveHandoffCancelled) {
		t.Fatalf("err = %v, want errLiveHandoffCancelled", err)
	}
	if m.launches != 0 || len(m.sent) != 0 {
		t.Errorf("launches=%d sent=%d, want 0/0", m.launches, len(m.sent))
	}
}

func TestGuardWinlogonOnlySession(t *testing.T) {
	origName, origActive, origStop := activeDesktopNameFn, isLiveSessionActiveFn, stopLiveSessionFn
	t.Cleanup(func() { activeDesktopNameFn, isLiveSessionActiveFn, stopLiveSessionFn = origName, origActive, origStop })
	isLiveSessionActiveFn = func(string) bool { return true }
	ticks := 0
	activeDesktopNameFn = func() (string, error) {
		ticks++
		if ticks < 3 {
			return "Winlogon", nil
		}
		return "Default", nil
	}
	var stopped []string
	stopLiveSessionFn = func(sid string) { stopped = append(stopped, sid) }

	done := make(chan struct{})
	go func() { guardWinlogonOnlySession("s1", time.Millisecond); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("vigia não saiu")
	}
	if len(stopped) != 1 || stopped[0] != "s1" || ticks != 3 {
		t.Errorf("stopped=%v ticks=%d, want [s1] no 3º tick", stopped, ticks)
	}
}

func TestGuardWinlogonOnlySessionExitsWhenSessionEnds(t *testing.T) {
	origActive, origStop := isLiveSessionActiveFn, stopLiveSessionFn
	t.Cleanup(func() { isLiveSessionActiveFn, stopLiveSessionFn = origActive, origStop })
	isLiveSessionActiveFn = func(string) bool { return false }
	stopLiveSessionFn = func(string) { t.Error("sessão já acabou, nada a parar") }
	guardWinlogonOnlySession("s1", time.Millisecond)
}

func TestWithActiveDesktopIfSessionZeroBlocksInputOffWinlogon(t *testing.T) {
	origZero, origOnly, origName, origWith := isSessionZeroFn, isWinlogonOnlySessionFn, activeDesktopNameFn, withActiveDesktopFn
	t.Cleanup(func() {
		isSessionZeroFn, isWinlogonOnlySessionFn, activeDesktopNameFn, withActiveDesktopFn = origZero, origOnly, origName, origWith
	})
	isSessionZeroFn = func(string) bool { return true }
	withActiveDesktopFn = func(fn func() error) error { return fn() }
	desktop := "Default"
	activeDesktopNameFn = func() (string, error) { return desktop, nil }

	injected := 0
	inject := func() error { injected++; return nil }

	isWinlogonOnlySessionFn = func(string) bool { return true }
	if err := withActiveDesktopIfSessionZero("s1", inject); err == nil || injected != 0 {
		t.Fatalf("sessão trocada na Default: err=%v injected=%d, want bloqueio", err, injected)
	}
	desktop = "Winlogon"
	if err := withActiveDesktopIfSessionZero("s1", inject); err != nil || injected != 1 {
		t.Fatalf("sessão trocada na Winlogon: err=%v injected=%d", err, injected)
	}

	// Sessão aberta na tela de login (não trocada) segue a desktop como antes.
	isWinlogonOnlySessionFn = func(string) bool { return false }
	desktop = "Default"
	if err := withActiveDesktopIfSessionZero("s2", inject); err != nil || injected != 2 {
		t.Fatalf("sessão comum: err=%v injected=%d", err, injected)
	}
}

func TestMarkLiveSessionWinlogonOnly(t *testing.T) {
	liveSessionsMu.Lock()
	liveSessions["mark-test"] = &liveSessionHandle{stopCh: make(chan struct{}), sessionZero: true}
	liveSessionsMu.Unlock()
	t.Cleanup(func() {
		liveSessionsMu.Lock()
		delete(liveSessions, "mark-test")
		liveSessionsMu.Unlock()
	})
	if isWinlogonOnlySession("mark-test") {
		t.Fatal("não marcada ainda")
	}
	markLiveSessionWinlogonOnly("mark-test")
	markLiveSessionWinlogonOnly("inexistente") // não pode criar entrada nem panicar
	if !isWinlogonOnlySession("mark-test") {
		t.Error("deveria estar marcada")
	}
	if isLiveSessionActive("inexistente") {
		t.Error("mark não pode criar sessão")
	}
}
