package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func handoffMsg(sid string) pipeMessage {
	return pipeMessage{Type: "start-live-session", RequestID: "r-" + sid, SessionID: sid, Mode: "normal", CompanionToken: "tok-" + sid}
}

// fakeLiveEnv: estado dos companions e do bloqueio, com registro das trocas.
type fakeLiveEnv struct {
	gen       uint64
	alive     bool
	locked    bool
	lockKnown bool
	sysErr    error
	userErr   error
	toSys     []pipeMessage
	toUsr     []pipeMessage
	stopped   []string
	released  []string // tirada do SYSTEM depois de troca
	relUser   []string // tirada do companion do usuário depois de troca
	sysLost   map[string]bool
	// fgElevated/fgKnown: resposta de foregroundElevated (janela elevada em
	// foco). Default fgKnown=false pra não afetar os testes antigos.
	fgElevated bool
	fgKnown    bool
	// ended: sessão que o companion dono responde não ter mais.
	ended     map[string]bool
	queries   int
	asked     []liveOwner
	forgotten []string
	// onMove roda dentro de toSystem/toUser (antes do resultado) -- simula um
	// stop chegando no meio da troca.
	onMove func()
}

func newFakeLiveEnv() *fakeLiveEnv {
	return &fakeLiveEnv{gen: 1, alive: true, lockKnown: true}
}

func (f *fakeLiveEnv) env() liveEnv {
	return liveEnv{
		userCompanion: func() (uint64, bool) { return f.gen, f.alive },
		consoleLock:   func() (bool, bool) { return f.locked, f.lockKnown },
		toSystem: func(m pipeMessage, still func() bool) error {
			if f.onMove != nil {
				f.onMove()
			}
			if !still() {
				return errLiveHandoffCancelled
			}
			f.toSys = append(f.toSys, m)
			return f.sysErr
		},
		toUser: func(m pipeMessage) error {
			if f.onMove != nil {
				f.onMove()
			}
			f.toUsr = append(f.toUsr, m)
			return f.userErr
		},
		systemHas:          func(sid string) bool { return !f.sysLost[sid] },
		foregroundElevated: func() (bool, bool) { return f.fgElevated, f.fgKnown },
		ownerHas: func(owner liveOwner, sid string) (bool, bool) {
			f.queries++
			f.asked = append(f.asked, owner)
			return !f.ended[sid], true
		},
		forgetEnded:   func(_ liveOwner, sid string) { f.forgotten = append(f.forgotten, sid) },
		stopUser:      func(sid string) { f.stopped = append(f.stopped, sid) },
		releaseSystem: func(sid string) { f.released = append(f.released, sid) },
		releaseUser:   func(sid string) { f.relUser = append(f.relUser, sid) },
	}
}

func ownerOf(h *liveHandoffState, sid string) liveOwner {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r, ok := h.routes[sid]; ok {
		return r.owner
	}
	return -1
}

func TestDesiredOwner(t *testing.T) {
	cases := []struct {
		name                           string
		alive, locked, known, elevated bool
		current, want                  liveOwner
	}{
		{"companion do usuário morto vai pro SYSTEM", false, false, true, false, ownerUser, ownerSystem},
		{"bloqueada vai pro SYSTEM", true, true, true, false, ownerUser, ownerSystem},
		{"desbloqueada volta pro usuário", true, false, true, false, ownerSystem, ownerUser},
		{"bloqueio desconhecido não move", true, false, false, false, ownerSystem, ownerSystem},
		{"bloqueio desconhecido sem dono vai pro usuário", true, false, false, false, ownerNone, ownerUser},
		{"janela elevada em foco vai pro SYSTEM (adminControl)", true, false, true, true, ownerUser, ownerSystem},
		{"janela elevada mas bloqueada é winlogon, não adminControl", true, true, true, true, ownerUser, ownerSystem},
		{"janela média volta pro usuário", true, false, true, false, ownerSystem, ownerUser},
		{"elevada com bloqueio desconhecido não move dono atual", true, false, false, true, ownerUser, ownerUser},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := desiredOwner(c.alive, c.locked, c.known, c.elevated, c.current); got != c.want {
				t.Errorf("got %v, want %v", got, c.want)
			}
		})
	}
}

func TestRouteWantsSystemForElevation(t *testing.T) {
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	normal := func() *liveRoute { return &liveRoute{msg: handoffMsg("s1")} } // Mode "normal"
	shadow := func() *liveRoute {
		r := &liveRoute{msg: handoffMsg("s1")}
		r.msg.Mode = "shadow"
		return r
	}

	// Elevada + Normal + leitura conhecida: quer SYSTEM e arma a carência.
	r := normal()
	if !routeWantsSystemForElevation(r, liveState{now: now, fgElevated: true, fgKnown: true}) {
		t.Fatal("elevada+Normal deveria querer SYSTEM")
	}
	if !r.elevatedUntil.After(now) {
		t.Fatal("deveria armar carência no futuro")
	}

	// Logo depois, foco virou média mas dentro da carência: mantém SYSTEM.
	if !routeWantsSystemForElevation(r, liveState{now: now.Add(2 * time.Second), fgElevated: false, fgKnown: true}) {
		t.Fatal("dentro da carência deveria manter SYSTEM")
	}
	// Passada a carência, foco média: solta pro usuário.
	if routeWantsSystemForElevation(r, liveState{now: now.Add(adminControlGrace + time.Second), fgElevated: false, fgKnown: true}) {
		t.Fatal("passada a carência, foco médio deveria soltar")
	}

	// Shadow nunca injeta input: nunca vai pro SYSTEM por elevação.
	if routeWantsSystemForElevation(shadow(), liveState{now: now, fgElevated: true, fgKnown: true}) {
		t.Fatal("Shadow não pode ir pro SYSTEM por elevação")
	}
	// Leitura incerta (fgKnown=false) sem carência prévia: não liga.
	if routeWantsSystemForElevation(normal(), liveState{now: now, fgElevated: true, fgKnown: false}) {
		t.Fatal("leitura incerta não deve ligar a elevação")
	}
}

func TestLiveRouterElevatedForegroundHandoff(t *testing.T) {
	t0 := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv() // alive, desbloqueado, lockKnown
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)

	// Janela elevada em foco: passa pro SYSTEM em adminControl.
	f.fgElevated, f.fgKnown = true, true
	h.tick(f.env(), t0)
	if len(f.toSys) != 1 {
		t.Fatalf("elevada deveria mandar 1 pro SYSTEM, veio %d", len(f.toSys))
	}
	if !f.toSys[0].AdminControl || f.toSys[0].RequireWinlogon {
		t.Errorf("troca por elevação = %+v, want AdminControl sem RequireWinlogon", f.toSys[0])
	}
	if ownerOf(&h, "s1") != ownerSystem {
		t.Fatal("dono deveria ser SYSTEM depois da troca")
	}

	// Foco voltou a ser janela média: dentro da carência, não volta ainda.
	f.fgElevated = false
	h.tick(f.env(), t0.Add(1*time.Second))
	if len(f.toUsr) != 0 {
		t.Fatalf("dentro da carência não deveria voltar pro usuário, veio %d", len(f.toUsr))
	}

	// Passada carência (e cooldown): volta pro companion do usuário.
	h.tick(f.env(), t0.Add(adminControlGrace+liveMoveCooldown+time.Second))
	if len(f.toUsr) != 1 || ownerOf(&h, "s1") != ownerUser {
		t.Fatalf("passada a carência deveria voltar pro usuário: toUsr=%d owner=%v", len(f.toUsr), ownerOf(&h, "s1"))
	}
}

func TestUserForegroundWindowElevatedReadsIntegrityInService(t *testing.T) {
	origSend, origPID := sendPipeRequestFn, pidIntegrityElevatedFn
	defer func() { sendPipeRequestFn, pidIntegrityElevatedFn = origSend, origPID }()

	// Companion do usuário devolve só o PID; o serviço lê a integridade dele.
	var gotPID uint32
	sendPipeRequestFn = func(msg pipeMessage, _ time.Duration) (pipeMessage, error) {
		if msg.Type != "foreground-elevated" {
			t.Fatalf("tipo de pipe inesperado: %q", msg.Type)
		}
		return pipeMessage{RequestID: msg.RequestID, ForegroundPID: 4321}, nil
	}
	pidIntegrityElevatedFn = func(pid uint32) (bool, bool) {
		gotPID = pid
		return true, true
	}
	if elevated, known := userForegroundWindowElevated(); !elevated || !known {
		t.Fatalf("esperava (true,true), veio (%v,%v)", elevated, known)
	}
	if gotPID != 4321 {
		t.Fatalf("serviço devia ler a integridade do PID 4321, leu %d", gotPID)
	}

	// Pipe falhou: não lê integridade, não troca de dono.
	pidIntegrityElevatedFn = func(uint32) (bool, bool) {
		t.Fatal("não deve ler integridade quando a pipe falha")
		return false, false
	}
	sendPipeRequestFn = func(pipeMessage, time.Duration) (pipeMessage, error) {
		return pipeMessage{}, errors.New("pipe caiu")
	}
	if elevated, known := userForegroundWindowElevated(); elevated || known {
		t.Fatalf("pipe falhou devia dar (false,false), veio (%v,%v)", elevated, known)
	}
}

func TestCompanionQueryForegroundElevatedReturnsPID(t *testing.T) {
	orig := foregroundWindowPIDFn
	defer func() { foregroundWindowPIDFn = orig }()
	foregroundWindowPIDFn = func() uint32 { return 777 }

	resp, ok := companionQueryPipeMessage(pipeMessage{Type: "foreground-elevated", RequestID: "r1"})
	if !ok {
		t.Fatal("foreground-elevated devia ser tratado")
	}
	if resp.ForegroundPID != 777 {
		t.Fatalf("devia devolver o PID 777, veio %d", resp.ForegroundPID)
	}
}

func TestLiveRouterWinlogonUnlockWithElevatedGoesViaUser(t *testing.T) {
	t0 := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)

	// Bloqueia: vai pro SYSTEM em winlogon (sem adminControl).
	f.locked = true
	h.tick(f.env(), t0)
	if len(f.toSys) != 1 || f.toSys[0].AdminControl {
		t.Fatalf("bloqueio deveria ir pro SYSTEM winlogon: toSys=%+v", f.toSys)
	}
	if ownerOf(&h, "s1") != ownerSystem {
		t.Fatal("dono deveria ser SYSTEM (winlogon)")
	}

	// Desbloqueia COM janela elevada em foco: NÃO pode ficar presa no SYSTEM
	// winlogon (gate winlogon bloquearia, winlogonGuard mataria) -- volta pro
	// companion do usuário primeiro.
	f.locked = false
	f.fgElevated, f.fgKnown = true, true
	t1 := t0.Add(liveMoveCooldown + time.Second)
	h.tick(f.env(), t1)
	if len(f.toUsr) != 1 || ownerOf(&h, "s1") != ownerUser {
		t.Fatalf("desbloqueio com elevada deveria voltar pro usuário: toUsr=%d owner=%v", len(f.toUsr), ownerOf(&h, "s1"))
	}

	// Janela elevada persistindo: tick seguinte re-handoffa User->System em
	// adminControl (troca de dono limpa, sem transição de sabor no mesmo dono).
	t2 := t1.Add(liveMoveCooldown + time.Second)
	h.tick(f.env(), t2)
	if len(f.toSys) != 2 || !f.toSys[1].AdminControl {
		t.Fatalf("elevada persistindo deveria re-handoffar pro SYSTEM adminControl: toSys=%+v", f.toSys)
	}
}

func TestSystemCompanionHandoffAdminControl(t *testing.T) {
	m := mockSystemCompanion(t)
	m.userOn = true // desbloqueada, logada: controle de janela elevada
	var s systemCompanionState
	s.sessions = map[string]struct{}{}

	msg := handoffMsg("s1")
	msg.AdminControl = true
	if err := s.handoffLiveSession(msg, func() bool { return true }); err != nil {
		t.Fatalf("troca adminControl falhou: %v", err)
	}
	if got := m.sent[0].msg; !got.AdminControl || got.RequireWinlogon {
		t.Errorf("adminControl = %+v, want AdminControl sem RequireWinlogon", got)
	}
	if !s.owns("s1") {
		t.Error("SYSTEM deveria ser dono da sessão adminControl")
	}

	// AdminControl sem usuário logado não faz sentido: recusado.
	m.userOn = false
	msg2 := handoffMsg("s2")
	msg2.AdminControl = true
	if err := s.handoffLiveSession(msg2, func() bool { return true }); err == nil {
		t.Error("adminControl sem usuário logado deveria ser recusado")
	}
}

func TestLiveRouterLockAndUnlock(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 21, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)

	h.tick(f.env(), t0)
	if len(f.toSys)+len(f.toUsr) != 0 {
		t.Fatal("desbloqueada com companion vivo: nada a trocar")
	}

	f.locked = true
	h.tick(f.env(), t0.Add(time.Second))
	if len(f.toSys) != 1 || f.toSys[0].SessionID != "s1" || f.toSys[0].CompanionToken != "tok-s1" {
		t.Fatalf("bloqueio: toSystem = %+v", f.toSys)
	}
	if ownerOf(&h, "s1") != ownerSystem || len(f.relUser) != 1 || len(f.stopped) != 0 {
		t.Errorf("owner=%v relUser=%v stopped=%v, want SYSTEM e origem liberada (com atraso)", ownerOf(&h, "s1"), f.relUser, f.stopped)
	}
	h.tick(f.env(), t0.Add(2*time.Second))
	if len(f.toSys) != 1 {
		t.Error("já está no SYSTEM: não pode trocar de novo")
	}

	f.locked = false
	h.tick(f.env(), t0.Add(3*time.Second))
	if len(f.toUsr) != 0 {
		t.Fatal("dentro do liveMoveCooldown a sessão não pode voltar")
	}
	h.tick(f.env(), t0.Add(time.Second+liveMoveCooldown))
	if len(f.toUsr) != 1 || f.toUsr[0].CompanionToken != "tok-s1" {
		t.Fatalf("desbloqueio: toUser = %+v", f.toUsr)
	}
	if ownerOf(&h, "s1") != ownerUser || len(f.released) != 1 || f.released[0] != "s1" {
		t.Errorf("owner=%v released=%v, want usuário e SYSTEM liberado", ownerOf(&h, "s1"), f.released)
	}
}

func TestLiveRouterLoginScreenSessionGoesToUserAfterLogin(t *testing.T) {
	t0 := time.Now()
	f := newFakeLiveEnv()
	f.alive = false
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerSystem, 0, t0)
	h.tick(f.env(), t0)
	if len(f.toSys)+len(f.toUsr) != 0 {
		t.Fatal("ninguém logado: fica no SYSTEM")
	}
	f.alive, f.gen = true, 2 // usuário logou, companion nasceu
	h.tick(f.env(), t0.Add(time.Second))
	if len(f.toUsr) != 1 || ownerOf(&h, "s1") != ownerUser || len(f.released) != 1 {
		t.Errorf("toUser=%d owner=%v released=%v", len(f.toUsr), ownerOf(&h, "s1"), f.released)
	}
}

func TestLiveRouterCompanionDiesThenComesBack(t *testing.T) {
	t0 := time.Now()
	f := newFakeLiveEnv()
	f.sysErr = errors.New("desktop ativa é \"Default\"") // crash com a área de trabalho na tela
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)

	f.alive = false
	h.tick(f.env(), t0)
	if len(f.toSys) != 1 || ownerOf(&h, "s1") != ownerNone {
		t.Fatalf("toSys=%d owner=%v", len(f.toSys), ownerOf(&h, "s1"))
	}
	h.tick(f.env(), t0.Add(500*time.Millisecond))
	if len(f.toSys) != 1 {
		t.Error("backoff de 1s depois da 1ª falha não respeitado")
	}
	h.tick(f.env(), t0.Add(1100*time.Millisecond))
	if len(f.toSys) != 2 {
		t.Errorf("toSys = %d, want 2 (nova tentativa depois do backoff)", len(f.toSys))
	}

	// Companion relançado (geração nova): a sessão reabre nele.
	f.alive, f.gen = true, 2
	h.tick(f.env(), t0.Add(10*time.Second))
	if len(f.toUsr) != 1 || ownerOf(&h, "s1") != ownerUser {
		t.Fatalf("toUsr=%d owner=%v", len(f.toUsr), ownerOf(&h, "s1"))
	}
	if len(f.released)+len(f.stopped)+len(f.relUser) != 0 {
		t.Errorf("nada a liberar (dono anterior: nenhum): released=%v stopped=%v relUser=%v", f.released, f.stopped, f.relUser)
	}
}

func TestLiveRouterNewCompanionGenerationLosesSession(t *testing.T) {
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, time.Now())
	f.gen = 2 // companion trocado entre ticks (vivo, mas outro processo)
	h.tick(f.env(), time.Now())
	if len(f.toUsr) != 1 {
		t.Errorf("toUsr = %d, want 1 (reabrir no companion novo)", len(f.toUsr))
	}
}

func TestLiveRouterUnknownLockStateKeepsOwner(t *testing.T) {
	f := newFakeLiveEnv()
	f.lockKnown = false
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerSystem, 0, time.Now())
	h.track(handoffMsg("s2"), ownerUser, 1, time.Now())
	h.tick(f.env(), time.Now())
	if len(f.toSys)+len(f.toUsr) != 0 {
		t.Errorf("erro lendo bloqueio não pode mover nada: toSys=%d toUsr=%d", len(f.toSys), len(f.toUsr))
	}
}

func TestLiveRouterStopDuringMoveToUser(t *testing.T) {
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerSystem, 0, time.Now())
	f.onMove = func() { h.untrack("s1") } // stop do dashboard no meio
	h.tick(f.env(), time.Now())
	if len(f.stopped) != 1 || f.stopped[0] != "s1" {
		t.Errorf("stopped = %v, want [s1] (sessão aberta no usuário depois do stop tem que ser fechada)", f.stopped)
	}
	if len(f.released) != 0 {
		t.Errorf("released = %v (o stop já cuidou do SYSTEM)", f.released)
	}
}

func TestLiveRouterStopDuringMoveToSystem(t *testing.T) {
	f := newFakeLiveEnv()
	f.locked = true
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, time.Now())
	f.onMove = func() { h.untrack("s1") }
	h.tick(f.env(), time.Now())
	if len(f.toSys)+len(f.stopped)+len(f.relUser) != 0 {
		t.Errorf("troca cancelada: toSys=%d stopped=%v relUser=%v", len(f.toSys), f.stopped, f.relUser)
	}
}

func TestLiveRouterDropsStaleRoutes(t *testing.T) {
	t0 := time.Now()
	f := newFakeLiveEnv()
	f.locked = true
	var h liveHandoffState
	h.track(handoffMsg("velha"), ownerUser, 1, t0)
	h.track(handoffMsg("nova"), ownerUser, 1, t0.Add(liveHandoffMaxAge))
	h.tick(f.env(), t0.Add(liveHandoffMaxAge+time.Minute))
	if len(f.toSys) != 1 || f.toSys[0].SessionID != "nova" {
		t.Errorf("toSys = %+v, want só [nova]", f.toSys)
	}
	if ownerOf(&h, "velha") != -1 {
		t.Error("velha deveria ter saído do registro")
	}
}

func TestLiveRouterReadsStateOnlyWithSessions(t *testing.T) {
	var h liveHandoffState
	h.tick(liveEnv{
		userCompanion: func() (uint64, bool) { t.Fatal("sem sessão não consulta companion"); return 0, false },
		consoleLock:   func() (bool, bool) { t.Fatal("sem sessão não consulta bloqueio"); return false, false },
	}, time.Now())
}

func TestLiveMoveBackoff(t *testing.T) {
	for failures, want := range map[int]time.Duration{1: time.Second, 2: 2 * time.Second, 5: 16 * time.Second, 6: liveMoveMaxBackoff, 50: liveMoveMaxBackoff} {
		if got := liveMoveBackoff(failures); got != want {
			t.Errorf("liveMoveBackoff(%d) = %v, want %v", failures, got, want)
		}
	}
}

// Stop chega enquanto a troca de OUTRA sessão segura o companion SYSTEM: a
// sessão parada nunca pode abrir no SYSTEM depois do stop.
func TestLiveRouterStopDuringOtherHandoffWithRealSystemCompanion(t *testing.T) {
	m := mockSystemCompanion(t)
	m.userOn = true
	var s systemCompanionState
	s.sessions = map[string]struct{}{}
	f := newFakeLiveEnv()
	f.locked = true
	env := f.env()
	var h liveHandoffState
	env.toSystem = func(msg pipeMessage, still func() bool) error {
		if len(m.sent) == 0 {
			other := "s2"
			if msg.SessionID == "s2" {
				other = "s1"
			}
			h.untrack(other)
		}
		return s.handoffLiveSession(msg, still)
	}
	h.track(handoffMsg("s1"), ownerUser, 1, time.Now())
	h.track(handoffMsg("s2"), ownerUser, 1, time.Now())
	h.tick(env, time.Now())
	if len(m.sent) != 1 || len(s.sessions) != 1 {
		t.Errorf("enviadas=%d no SYSTEM=%d, want 1/1 (a cancelada não pode ir)", len(m.sent), len(s.sessions))
	}
}

func TestSystemCompanionHandoffRequireWinlogonOnlyWithLoggedUser(t *testing.T) {
	m := mockSystemCompanion(t)
	m.userOn = true // bloqueada / saindo: o usuário ainda consta como logado
	var s systemCompanionState
	s.sessions = map[string]struct{}{}

	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err != nil {
		t.Fatalf("troca falhou: %v", err)
	}
	if got := m.sent[0].msg; !got.RequireWinlogon || got.SessionID != "s1" || got.CompanionToken != "tok-s1" {
		t.Errorf("com usuário logado: mensagem = %+v, want RequireWinlogon", got)
	}
	if !s.owns("s1") {
		t.Error("SYSTEM deveria ser dono da sessão depois da troca (stop vai pra ele)")
	}
	if err := s.startLiveSession(handoffMsg("s2")); err == nil {
		t.Error("start comum com usuário logado continua recusado")
	}

	m.userOn = false // logoff terminou: tela de login
	if err := s.handoffLiveSession(handoffMsg("s3"), func() bool { return true }); err != nil {
		t.Fatal(err)
	}
	if m.sent[len(m.sent)-1].msg.RequireWinlogon {
		t.Error("sem usuário logado é tela de login comum: sem RequireWinlogon")
	}
}

func TestSystemCompanionHandoffRefusedKeepsProcess(t *testing.T) {
	m := mockSystemCompanion(t)
	m.userOn = true
	m.respError = "troca de sessão recusada: desktop ativa é \"Default\", não Winlogon"
	var s systemCompanionState
	s.sessions = map[string]struct{}{}

	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err == nil || !strings.Contains(err.Error(), "Winlogon") {
		t.Fatalf("err = %v, want recusa por Winlogon", err)
	}
	if m.kills != 0 {
		t.Errorf("kills = %d, want 0 (retentativa não pode relançar processo)", m.kills)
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

// mockSystemPredicate: estado lido por systemInputAllowed.
type systemPredicateMock struct {
	desktop                       string
	desktopErr                    error
	locked, shuttingDown, hasUser bool
}

func mockSystemPredicate(t *testing.T) *systemPredicateMock {
	t.Helper()
	p := &systemPredicateMock{desktop: "Default", hasUser: true}
	origName, origShut, origLock, origUser := activeDesktopNameFn, sessionShuttingDownFn, ownSessionLockedFn, ownSessionHasUserFn
	t.Cleanup(func() {
		activeDesktopNameFn, sessionShuttingDownFn, ownSessionLockedFn, ownSessionHasUserFn = origName, origShut, origLock, origUser
	})
	activeDesktopNameFn = func() (string, error) { return p.desktop, p.desktopErr }
	sessionShuttingDownFn = func() bool { return p.shuttingDown }
	ownSessionLockedFn = func() bool { return p.locked }
	ownSessionHasUserFn = func() bool { return p.hasUser }
	return p
}

func TestSystemInputAllowed(t *testing.T) {
	p := mockSystemPredicate(t)
	cases := []struct {
		name                          string
		desktop                       string
		locked, shuttingDown, hasUser bool
		ok                            bool
	}{
		{"área de trabalho, bloqueada", "Default", true, false, true, false},
		{"tela de bloqueio", "Winlogon", true, false, true, true},
		{"saindo/reiniciando", "Winlogon", false, true, true, true},
		{"tela de login sem ninguém", "Winlogon", false, false, false, true},
		{"UAC/Ctrl+Alt+Del desbloqueado", "Winlogon", false, false, true, false},
		{"área de trabalho logo depois do login", "Default", false, false, true, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p.desktop, p.locked, p.shuttingDown, p.hasUser = c.desktop, c.locked, c.shuttingDown, c.hasUser
			if err := systemInputAllowed(); (err == nil) != c.ok {
				t.Errorf("err = %v, want ok=%v", err, c.ok)
			}
		})
	}
	p.desktop, p.desktopErr, p.locked = "", errors.New("acesso negado"), true
	if systemInputAllowed() == nil {
		t.Error("erro lendo a desktop tem que barrar")
	}
}

func TestSystemAdminInputAllowed(t *testing.T) {
	p := mockSystemPredicate(t)
	cases := []struct {
		name    string
		desktop string
		hasUser bool
		ok      bool
	}{
		{"janela elevada na área de trabalho", "Default", true, true},
		{"secure desktop (UAC/Ctrl+Alt+Del) fica de fora", "Winlogon", true, false},
		{"Default sem usuário logado", "Default", false, false},
		{"protetor de tela fica de fora", "Screen-saver", true, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p.desktop, p.hasUser = c.desktop, c.hasUser
			if err := systemAdminInputAllowed(); (err == nil) != c.ok {
				t.Errorf("err = %v, want ok=%v", err, c.ok)
			}
		})
	}
	p.desktop, p.desktopErr = "", errors.New("acesso negado")
	if systemAdminInputAllowed() == nil {
		t.Error("erro lendo a desktop tem que barrar")
	}
}

func TestCompanionStartLiveSessionRequireWinlogon(t *testing.T) {
	setSystemModeForTest(t, true)
	origStart, origMark, origActive := startLiveSessionFn, markLiveSessionWinlogonOnlyFn, isLiveSessionActiveFn
	t.Cleanup(func() {
		startLiveSessionFn, markLiveSessionWinlogonOnlyFn, isLiveSessionActiveFn = origStart, origMark, origActive
	})
	started := 0
	startLiveSessionFn = func(string, string, string, string, bool) bool { started++; return true }
	var marked []string
	markLiveSessionWinlogonOnlyFn = func(sid string) { marked = append(marked, sid) }
	isLiveSessionActiveFn = func(string) bool { return false } // vigia sai na hora
	p := mockSystemPredicate(t)

	cfg := &Config{ServerURL: "https://real.test"}
	msg := pipeMessage{Type: "start-live-session", RequestID: "r1", SessionID: "s1", RequireWinlogon: true}
	try := func(name string, wantOK bool) {
		t.Helper()
		before := started
		resp := handleCompanionPipeMessage(msg, cfg)
		if ok := resp.Error == "" && started == before+1; ok != wantOK {
			t.Fatalf("%s: resp=%+v started=%d->%d, want aceita=%v", name, resp, before, started, wantOK)
		}
	}

	p.locked = true
	try("área de trabalho na tela, mesmo bloqueada", false)
	p.desktop, p.locked = "winlogon", false // nome comparado sem diferenciar maiúsculas
	try("Winlogon desbloqueada (UAC, Ctrl+Alt+Del)", false)
	p.locked = true
	try("tela de bloqueio", true)
	p.locked, p.shuttingDown = false, true
	msg.SessionID = "s2"
	try("saindo/reiniciando", true)
	if len(marked) != 2 {
		t.Errorf("sessões trocadas marcadas winlogonOnly = %v, want 2", marked)
	}

	p.desktop, p.shuttingDown = "Default", false
	msg.RequireWinlogon, msg.SessionID = false, "s3"
	try("tela de login comum (sem RequireWinlogon) não consulta a desktop", true)
	if len(marked) != 2 {
		t.Errorf("sessão comum não pode ser marcada winlogonOnly: %v", marked)
	}

	// Start repetido devolve o erro reconhecido pelo roteador como "já tem".
	startLiveSessionFn = func(string, string, string, string, bool) bool { return false }
	if resp := handleCompanionPipeMessage(msg, cfg); !isLiveSessionAlreadyActive(errors.New(resp.Error)) {
		t.Errorf("resp = %+v, want erro de sessão já ativa", resp)
	}
}

func TestCompanionStartLiveSessionAdminControl(t *testing.T) {
	setSystemModeForTest(t, true)
	origStart, origWin, origAdmin, origActive := startLiveSessionFn, markLiveSessionWinlogonOnlyFn, markLiveSessionAdminControlFn, isLiveSessionActiveFn
	t.Cleanup(func() {
		startLiveSessionFn, markLiveSessionWinlogonOnlyFn, markLiveSessionAdminControlFn, isLiveSessionActiveFn = origStart, origWin, origAdmin, origActive
	})
	startLiveSessionFn = func(string, string, string, string, bool) bool { return true }
	var winMarked, adminMarked []string
	markLiveSessionWinlogonOnlyFn = func(sid string) { winMarked = append(winMarked, sid) }
	markLiveSessionAdminControlFn = func(sid string) { adminMarked = append(adminMarked, sid) }
	isLiveSessionActiveFn = func(string) bool { return false }

	cfg := &Config{ServerURL: "https://real.test"}
	// adminControl NÃO passa por RequireWinlogon: não consulta a desktop, não
	// liga o winlogonGuard, só marca a sessão adminControl.
	msg := pipeMessage{Type: "start-live-session", RequestID: "r1", SessionID: "s1", Mode: "normal", AdminControl: true}
	resp := handleCompanionPipeMessage(msg, cfg)
	if resp.Error != "" {
		t.Fatalf("adminControl recusado: %+v", resp)
	}
	if len(adminMarked) != 1 || adminMarked[0] != "s1" {
		t.Errorf("adminControl marcado = %v, want [s1]", adminMarked)
	}
	if len(winMarked) != 0 {
		t.Errorf("adminControl não pode ser marcado winlogonOnly: %v", winMarked)
	}
}

func withConsoleLock(t *testing.T, locked, known bool) {
	t.Helper()
	orig := sessionLockStateFn
	t.Cleanup(func() { sessionLockStateFn = orig })
	sessionLockStateFn = func(uint32) (bool, bool) { return locked, known }
}

func startCmd(sid string) Command {
	return Command{ID: "c-" + sid, Type: "start-live-session", Params: json.RawMessage(`{"sessionId":"` + sid + `","mode":"normal","companionToken":"tok"}`)}
}

func TestHandleStartLiveSessionTracksOnlyWithFlag(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	withFakeLiveCompanion(t)
	withConsoleLock(t, false, true)
	orig := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = orig })
	var stops []string
	sendPipeRequestFn = func(msg pipeMessage, _ time.Duration) (pipeMessage, error) {
		if msg.Type == "stop-live-session" {
			stops = append(stops, msg.SessionID)
		}
		return pipeMessage{RequestID: msg.RequestID}, nil
	}

	a := newTestAgent("https://exemplo.test")
	if _, err := a.handleStartLiveSession(startCmd("s1")); err != nil {
		t.Fatal(err)
	}
	if len(a.liveHandoff.routes) != 0 {
		t.Error("flag desligada: nada pode ser registrado")
	}

	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	b := newTestAgent("https://exemplo.test")
	b.companionGen.Store(7)
	if _, err := b.handleStartLiveSession(startCmd("s1")); err != nil {
		t.Fatal(err)
	}
	r := b.liveHandoff.routes["s1"]
	if r == nil || r.owner != ownerUser || r.userGen != 7 || r.msg.CompanionToken != "tok" {
		t.Fatalf("registro = %+v", r)
	}

	if _, err := b.handleStopLiveSession(Command{ID: "c2", Type: "stop-live-session", Params: json.RawMessage(`{"sessionId":"s1"}`)}); err != nil {
		t.Fatal(err)
	}
	if len(b.liveHandoff.routes) != 0 || len(stops) != 1 {
		t.Errorf("stop: routes=%d stops=%v", len(b.liveHandoff.routes), stops)
	}
}

func TestHandleStartLiveSessionPipeFailureNotTracked(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	withFakeLiveCompanion(t)
	withConsoleLock(t, false, true)
	orig := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = orig })
	sendPipeRequestFn = func(pipeMessage, time.Duration) (pipeMessage, error) { return pipeMessage{}, errors.New("pipe fora") }

	a := newTestAgent("https://exemplo.test")
	if _, err := a.handleStartLiveSession(startCmd("s1")); err == nil {
		t.Fatal("esperava erro")
	}
	if len(a.liveHandoff.routes) != 0 {
		t.Error("sessão que não abriu não pode ser registrada")
	}
}

func TestHandleStartLiveSessionWhileLocked(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	m := mockSystemCompanion(t)
	m.userOn = true
	// mockSystemCompanion: handle 0 (companion do usuário) sempre morto; aqui
	// o do usuário está vivo.
	isCompanionAliveFn = func(windows.Handle) bool { return true }
	withConsoleLock(t, true, true)
	orig := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = orig })
	userStarts := 0
	sendPipeRequestFn = func(msg pipeMessage, _ time.Duration) (pipeMessage, error) {
		userStarts++
		return pipeMessage{RequestID: msg.RequestID}, nil
	}

	a := newTestAgent("https://exemplo.test")
	out, err := a.handleStartLiveSession(startCmd("s1"))
	if err != nil || !strings.Contains(out, "bloqueada") {
		t.Fatalf("out=%q err=%v", out, err)
	}
	if userStarts != 0 || len(m.sent) != 1 || !m.sent[0].msg.RequireWinlogon {
		t.Errorf("userStarts=%d sent=%d, want só o SYSTEM com RequireWinlogon", userStarts, len(m.sent))
	}
	if r := a.liveHandoff.routes["s1"]; r == nil || r.owner != ownerSystem {
		t.Errorf("registro = %+v, want dono SYSTEM", r)
	}

	// SYSTEM recusa: segue pelo companion do usuário, como antes.
	m.respError = "troca de sessão recusada"
	out, err = a.handleStartLiveSession(startCmd("s2"))
	if err != nil || strings.Contains(out, "SYSTEM") || userStarts != 1 {
		t.Errorf("fallback: out=%q err=%v userStarts=%d", out, err, userStarts)
	}
	if r := a.liveHandoff.routes["s2"]; r == nil || r.owner != ownerUser {
		t.Errorf("registro = %+v, want dono usuário", r)
	}
}

func TestHandleStartLiveSessionLoginScreenTracksSystem(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	mockSystemCompanion(t) // ninguém logado, companion do usuário morto
	a := newTestAgent("https://exemplo.test")
	if _, err := a.handleStartLiveSession(startCmd("s1")); err != nil {
		t.Fatal(err)
	}
	if r := a.liveHandoff.routes["s1"]; r == nil || r.owner != ownerSystem {
		t.Errorf("registro = %+v, want dono SYSTEM (volta pro usuário quando alguém logar)", r)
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

func TestGuardWinlogonOnlySessionGrace(t *testing.T) {
	origActive, origStop := isLiveSessionActiveFn, stopLiveSessionFn
	t.Cleanup(func() { isLiveSessionActiveFn, stopLiveSessionFn = origActive, origStop })
	isLiveSessionActiveFn = func(string) bool { return true }
	p := mockSystemPredicate(t)
	p.desktop, p.locked = "Winlogon", false // UAC com a máquina desbloqueada: conta pro prazo
	var stopped []string
	stopLiveSessionFn = func(sid string) { stopped = append(stopped, sid) }

	start := time.Now()
	done := make(chan struct{})
	go func() { guardWinlogonOnlySession("s1", time.Millisecond, 50*time.Millisecond); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("vigia não saiu")
	}
	if len(stopped) != 1 || stopped[0] != "s1" {
		t.Errorf("stopped = %v, want [s1]", stopped)
	}
	if time.Since(start) < 50*time.Millisecond {
		t.Error("encerrou antes do prazo")
	}
}

func TestGuardWinlogonOnlySessionKeepsWhileAllowed(t *testing.T) {
	origActive, origStop := isLiveSessionActiveFn, stopLiveSessionFn
	t.Cleanup(func() { isLiveSessionActiveFn, stopLiveSessionFn = origActive, origStop })
	ticks := 0
	isLiveSessionActiveFn = func(string) bool { ticks++; return ticks < 20 }
	p := mockSystemPredicate(t)
	p.desktop, p.locked = "Winlogon", true
	stopLiveSessionFn = func(string) { t.Error("tela de bloqueio é permitida: não pode encerrar") }
	guardWinlogonOnlySession("s1", time.Millisecond, 5*time.Millisecond)
}

func TestGuardWinlogonOnlySessionExitsWhenSessionEnds(t *testing.T) {
	origActive, origStop := isLiveSessionActiveFn, stopLiveSessionFn
	t.Cleanup(func() { isLiveSessionActiveFn, stopLiveSessionFn = origActive, origStop })
	isLiveSessionActiveFn = func(string) bool { return false }
	stopLiveSessionFn = func(string) { t.Error("sessão já acabou, nada a parar") }
	guardWinlogonOnlySession("s1", time.Millisecond, time.Hour)
}

func TestWithActiveDesktopIfSessionZeroBlocksSystemInput(t *testing.T) {
	origZero, origOnly, origWith, origCached := isSessionZeroFn, isWinlogonOnlySessionFn, withActiveDesktopFn, systemInputAllowedCachedFn
	t.Cleanup(func() {
		isSessionZeroFn, isWinlogonOnlySessionFn, withActiveDesktopFn, systemInputAllowedCachedFn = origZero, origOnly, origWith, origCached
	})
	isSessionZeroFn = func(string) bool { return true }
	withActiveDesktopFn = func(fn func() error) error { return fn() }
	var allowed error
	systemInputAllowedCachedFn = func() error { return allowed }

	injected := 0
	inject := func() error { injected++; return nil }

	// Sessão trocada pro SYSTEM (winlogonOnly).
	isWinlogonOnlySessionFn = func(string) bool { return true }
	allowed = errors.New("área de trabalho")
	if err := withActiveDesktopIfSessionZero("s1", inject); err == nil || injected != 0 {
		t.Fatalf("sessão trocada fora do permitido: err=%v injected=%d, want bloqueio", err, injected)
	}
	allowed = nil
	if err := withActiveDesktopIfSessionZero("s1", inject); err != nil || injected != 1 {
		t.Fatalf("sessão trocada permitida: err=%v injected=%d", err, injected)
	}

	// Sessão aberta na tela de login, dentro do companion SYSTEM: mesma trava
	// (depois que alguém loga, nada de input como SYSTEM na área de trabalho).
	isWinlogonOnlySessionFn = func(string) bool { return false }
	setSystemModeForTest(t, true)
	allowed = errors.New("área de trabalho logo depois do login")
	if err := withActiveDesktopIfSessionZero("s2", inject); err == nil || injected != 1 {
		t.Fatalf("companion SYSTEM fora do permitido: err=%v injected=%d", err, injected)
	}

	// Modo session-zero antigo do próprio serviço (fora do companion SYSTEM):
	// sem mudança.
	companionSystemMode = false
	if err := withActiveDesktopIfSessionZero("s3", inject); err != nil || injected != 2 {
		t.Fatalf("session-zero do serviço: err=%v injected=%d", err, injected)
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

func TestParseWTSInfoExLockFlags(t *testing.T) {
	buf := func(level, flags uint32) []byte {
		b := make([]byte, 64)
		b[0], b[1], b[2], b[3] = byte(level), byte(level>>8), byte(level>>16), byte(level>>24)
		b[16], b[17], b[18], b[19] = byte(flags), byte(flags>>8), byte(flags>>16), byte(flags>>24)
		return b
	}
	cases := []struct {
		name          string
		b             []byte
		locked, known bool
	}{
		{"bloqueada", buf(1, 0), true, true},
		{"desbloqueada", buf(1, 1), false, true},
		{"desconhecido", buf(1, 0xFFFFFFFF), false, false},
		{"level errado", buf(2, 0), false, false},
		{"curto", make([]byte, 10), false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			l, k := parseWTSInfoExLockFlags(c.b)
			if l != c.locked || k != c.known {
				t.Errorf("got (%v,%v), want (%v,%v)", l, k, c.locked, c.known)
			}
		})
	}
}

func TestLiveRouterSystemLostReopens(t *testing.T) {
	t0 := time.Now()
	f := newFakeLiveEnv()
	f.locked = true
	f.sysLost = map[string]bool{}
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerSystem, 0, t0)
	h.tick(f.env(), t0)
	if len(f.toSys) != 0 {
		t.Fatal("SYSTEM ainda tem a sessão: nada a fazer")
	}
	f.sysLost["s1"] = true // processo SYSTEM morreu (ex.: logoff troca a sessão do console)
	h.tick(f.env(), t0.Add(time.Second))
	if len(f.toSys) != 1 || ownerOf(&h, "s1") != ownerSystem {
		t.Errorf("toSys=%d owner=%v, want reaberta no SYSTEM", len(f.toSys), ownerOf(&h, "s1"))
	}
}

func TestLiveRouterDropsOrphanAfterRelayGrace(t *testing.T) {
	t0 := time.Now()
	f := newFakeLiveEnv()
	f.alive = false
	f.sysErr = errors.New("recusada")
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)
	h.tick(f.env(), t0)
	if ownerOf(&h, "s1") != ownerNone {
		t.Fatalf("owner = %v, want nenhum", ownerOf(&h, "s1"))
	}
	h.tick(f.env(), t0.Add(liveRouteOrphanTimeout+time.Second))
	if ownerOf(&h, "s1") != -1 {
		t.Error("sessão sem companion além do prazo do relay deveria ser descartada")
	}
}

func TestLiveRouterAlreadyActiveCountsAsSuccess(t *testing.T) {
	f := newFakeLiveEnv()
	f.locked = true
	f.sysErr = errors.New("companion retornou erro: sessão s1 " + liveSessionAlreadyActiveMsg)
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, time.Now())
	h.tick(f.env(), time.Now())
	if ownerOf(&h, "s1") != ownerSystem {
		t.Errorf("owner = %v, want SYSTEM (destino já tinha a sessão)", ownerOf(&h, "s1"))
	}
}

func TestLiveRouterBackoffResetsWhenTargetChanges(t *testing.T) {
	t0 := time.Now()
	f := newFakeLiveEnv()
	f.locked = true
	f.sysErr = errors.New("recusada")
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerSystem, 0, t0)
	f.locked = false
	f.userErr = errors.New("pipe fora")
	for i := 0; i < 4; i++ { // falhas acumuladas indo pro usuário
		h.tick(f.env(), t0.Add(time.Duration(i)*time.Minute))
	}
	f.alive = false // agora o destino é o SYSTEM: não herda o backoff
	f.sysLost = map[string]bool{"s1": true}
	f.sysErr = nil
	h.tick(f.env(), t0.Add(4*time.Minute))
	if ownerOf(&h, "s1") != ownerSystem {
		t.Errorf("owner = %v, want SYSTEM na hora (backoff zerado com o destino novo)", ownerOf(&h, "s1"))
	}
}

func TestSystemCompanionHasLiveSessionDetectsDeadProcess(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err != nil {
		t.Fatal(err)
	}
	if !s.hasLiveSession("s1") {
		t.Fatal("processo vivo com a sessão")
	}
	m.alive = false // morreu junto com a sessão do Windows (logoff)
	if s.hasLiveSession("s1") {
		t.Error("processo morto não pode contar como tendo a sessão")
	}
	if !s.owns("s1") {
		t.Error("sessão tem que ir pra ended (stop do dashboard responde OK)")
	}
}

func TestLiveRouterReopensDeadOwnerDuringCooldown(t *testing.T) {
	t0 := time.Now()
	f := newFakeLiveEnv()
	f.alive = false // logoff do reinício: companion do usuário morreu
	f.sysLost = map[string]bool{}
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)
	h.tick(f.env(), t0)
	if ownerOf(&h, "s1") != ownerSystem {
		t.Fatalf("owner = %v, want SYSTEM", ownerOf(&h, "s1"))
	}
	f.sysLost["s1"] = true // o SYSTEM recém-lançado morreu logo em seguida
	h.tick(f.env(), t0.Add(500*time.Millisecond))
	if len(f.toSys) != 2 {
		t.Errorf("toSys = %d, want reaberta na hora, sem esperar o liveMoveCooldown", len(f.toSys))
	}
}

func TestCompanionCreateFlags(t *testing.T) {
	sys := companionCreateFlags(true)
	if sys&windows.DETACHED_PROCESS == 0 || sys&windows.CREATE_NO_WINDOW != 0 {
		t.Errorf("companion SYSTEM sem console: flags=%#x", sys)
	}
	usr := companionCreateFlags(false)
	if usr&windows.CREATE_NO_WINDOW == 0 || usr&windows.DETACHED_PROCESS != 0 {
		t.Errorf("companion do usuário mantém CREATE_NO_WINDOW: flags=%#x", usr)
	}
	for _, f := range []uint32{sys, usr} {
		if f&windows.CREATE_SUSPENDED == 0 || f&windows.CREATE_UNICODE_ENVIRONMENT == 0 {
			t.Errorf("flags=%#x sem CREATE_SUSPENDED/CREATE_UNICODE_ENVIRONMENT", f)
		}
	}
}

func TestWarnLimiter(t *testing.T) {
	l := warnLimiter{every: 5 * time.Second}
	t0 := time.Now()
	if !l.allow(t0) || l.allow(t0.Add(time.Second)) || !l.allow(t0.Add(6*time.Second)) {
		t.Error("esperado: 1º passa, repetido em 1s barra, depois de 5s passa")
	}
}

func TestSystemCompanionHasLiveSessionConsoleMovedAway(t *testing.T) {
	mockSystemCompanion(t)
	var s systemCompanionState
	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err != nil {
		t.Fatal(err)
	}
	orig := consoleSessionIDFn
	t.Cleanup(func() { consoleSessionIDFn = orig })
	consoleSessionIDFn = func() (uint32, error) { return 0, errors.New("transição") }
	if !s.hasLiveSession("s1") {
		t.Fatal("erro lendo o console não pode derrubar a sessão")
	}
	consoleSessionIDFn = func() (uint32, error) { return s.consoleSession + 1, nil } // logoff: sessão nova no console
	if s.hasLiveSession("s1") {
		t.Error("processo preso na sessão que saiu do console não pode contar como tendo a sessão")
	}
	if !s.owns("s1") {
		t.Error("sessão tem que ir pra ended")
	}
}

func TestHandleStartLiveSessionLockedBeforeUserCompanion(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	m := mockSystemCompanion(t)
	origLogged := consoleHasLoggedUserFn
	t.Cleanup(func() { consoleHasLoggedUserFn = origLogged })
	consoleHasLoggedUserFn = func(uint32) (bool, error) { return true, nil } // logado pelo próprio Windows
	withConsoleLock(t, true, true)

	a := newTestAgent("https://exemplo.test") // sem companion do usuário
	out, err := a.handleStartLiveSession(startCmd("s1"))
	if err != nil {
		t.Fatalf("err = %v, want tela de bloqueio pelo companion SYSTEM", err)
	}
	if !strings.Contains(out, "bloqueada") || ownerOf(&a.liveHandoff, "s1") != ownerSystem {
		t.Errorf("out=%q owner=%v", out, ownerOf(&a.liveHandoff, "s1"))
	}
	if len(m.sent) != 1 || !m.sent[0].msg.RequireWinlogon {
		t.Errorf("pedido ao SYSTEM sem RequireWinlogon com usuário logado: %+v", m.sent)
	}
}

// Sessão que acabou sozinha no companion (servidor encerrou: janela fechada
// sem o stop chegar) sai do roteador -- antes ficava e era reaberta a cada
// bloqueio/reinício, levando 4000 (AUXILIAR-ASS, 21/12/2026).
func TestLiveRouterDropsRouteEndedInOwner(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("viva"), ownerUser, 1, t0)
	h.track(handoffMsg("morta"), ownerUser, 1, t0)
	f.ended = map[string]bool{"morta": true}

	h.tick(f.env(), t0)
	if ownerOf(&h, "morta") != -1 {
		t.Fatal("sessão que o companion não tem mais tem que sair do roteador")
	}
	if ownerOf(&h, "viva") != ownerUser {
		t.Fatal("sessão viva não pode sair")
	}

	f.locked = true
	h.tick(f.env(), t0.Add(time.Second))
	if len(f.toSys) != 1 || f.toSys[0].SessionID != "viva" {
		t.Errorf("bloqueio só pode mover a sessão viva, toSystem = %+v", f.toSys)
	}
}

func TestLiveRouterReconcileThrottled(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)
	for i := 0; i < 20; i++ { // 10s de ticks de 500ms
		h.tick(f.env(), t0.Add(time.Duration(i)*liveHandoffTick))
	}
	if f.queries != 1 {
		t.Errorf("perguntas = %d em 10s, want 1 (a cada %s)", f.queries, liveReconcileEvery)
	}
	h.tick(f.env(), t0.Add(liveReconcileEvery))
	if f.queries != 2 {
		t.Errorf("perguntas = %d, want 2 depois de %s", f.queries, liveReconcileEvery)
	}
}

func TestLiveRouterReconcileKeepsRoute(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	cases := []struct {
		name  string
		setup func(f *fakeLiveEnv, env *liveEnv)
	}{
		{"resposta desconhecida (pipe falhou)", func(_ *fakeLiveEnv, env *liveEnv) {
			env.ownerHas = func(liveOwner, string) (bool, bool) { return false, false }
		}},
		{"companion do usuário relançado durante a pergunta", func(f *fakeLiveEnv, env *liveEnv) {
			env.ownerHas = func(liveOwner, string) (bool, bool) {
				f.gen++ // o processo novo é que respondeu "não"
				return false, true
			}
		}},
		{"companion do usuário morreu durante a pergunta", func(f *fakeLiveEnv, env *liveEnv) {
			env.ownerHas = func(liveOwner, string) (bool, bool) {
				f.alive = false
				return false, true
			}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFakeLiveEnv()
			env := f.env()
			c.setup(f, &env)
			var h liveHandoffState
			h.track(handoffMsg("s1"), ownerUser, 1, t0)
			h.reconcile(env)
			if ownerOf(&h, "s1") != ownerUser {
				t.Errorf("rota não pode sair, owner = %v", ownerOf(&h, "s1"))
			}
		})
	}
}

// Troca terminada no meio da pergunta (rota mudou de dono): a resposta é
// sobre o dono antigo, não descarta.
func TestLiveRouterReconcileRouteMovedDuringQuery(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)
	env := f.env()
	env.ownerHas = func(liveOwner, string) (bool, bool) {
		h.mu.Lock()
		h.routes["s1"].owner = ownerSystem
		h.routes["s1"].settledUntil = t0.Add(liveMoveCooldown)
		h.mu.Unlock()
		return false, true
	}
	h.reconcile(env)
	if ownerOf(&h, "s1") != ownerSystem {
		t.Errorf("rota trocada no meio não pode sair, owner = %v", ownerOf(&h, "s1"))
	}
}

func TestLiveRouterReconcileSkipsUnsettled(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	f.ended = map[string]bool{"sem-dono": true, "trocando": true}
	var h liveHandoffState
	h.track(handoffMsg("sem-dono"), ownerNone, 0, t0)
	h.track(handoffMsg("trocando"), ownerUser, 1, t0)
	h.routes["trocando"].moving = true
	h.reconcile(f.env())
	if f.queries != 0 {
		t.Errorf("perguntas = %d, want 0 (sem dono ou troca em andamento)", f.queries)
	}
}

func TestCompanionPipeLiveSessionActive(t *testing.T) {
	origStatus := liveSessionStatusFn
	t.Cleanup(func() { liveSessionStatusFn = origStatus })
	yes, no := true, false
	liveSessionStatusFn = func(sid string) *bool {
		switch sid {
		case "viva":
			return &yes
		case "encerrada":
			return &no
		}
		return nil
	}
	for _, system := range []bool{false, true} {
		setSystemModeForTest(t, system)
		for sid, want := range map[string]*bool{"viva": &yes, "encerrada": &no, "trocada": nil} {
			resp := handleCompanionPipeMessage(pipeMessage{Type: "live-session-active", RequestID: "r1", SessionID: sid}, &Config{})
			if resp.Error != "" || resp.RequestID != "r1" || (resp.Active == nil) != (want == nil) || (want != nil && *resp.Active != *want) {
				t.Errorf("system=%v sid=%s: resp %+v, want %v", system, sid, resp, want)
			}
		}
	}
}

func TestUserCompanionHasLiveSession(t *testing.T) {
	orig := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = orig })
	yes, no := true, false
	cases := []struct {
		name             string
		resp             pipeMessage
		err              error
		wantHas, wantKno bool
	}{
		{"tem", pipeMessage{Active: &yes}, nil, true, true},
		{"não tem", pipeMessage{Active: &no}, nil, false, true},
		{"companion sem a pergunta", pipeMessage{}, nil, false, false},
		{"pipe falhou", pipeMessage{}, errors.New("pipe fora"), false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sendPipeRequestFn = func(msg pipeMessage, _ time.Duration) (pipeMessage, error) {
				if msg.Type != "live-session-active" || msg.SessionID != "s1" {
					t.Errorf("pedido %+v", msg)
				}
				return c.resp, c.err
			}
			has, known := userCompanionHasLiveSession("s1")
			if has != c.wantHas || known != c.wantKno {
				t.Errorf("got (%v,%v), want (%v,%v)", has, known, c.wantHas, c.wantKno)
			}
		})
	}
}

func TestSystemCompanionLiveSessionActive(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err != nil {
		t.Fatal(err)
	}
	active := true
	sendSystemPipeRequestFn = func(msg pipeMessage, _ time.Duration, pid uint32) (pipeMessage, error) {
		if msg.Type != "live-session-active" || pid != fakeSystemCompanionPID {
			t.Errorf("pedido %+v pid %d", msg, pid)
		}
		a := active
		return pipeMessage{RequestID: msg.RequestID, Active: &a}, nil
	}
	if has, known := s.liveSessionActive("s1"); !has || !known {
		t.Fatalf("got (%v,%v), want (true,true)", has, known)
	}
	if m.kills != 0 {
		t.Fatal("sessão viva: nada a encerrar")
	}

	active = false
	if has, known := s.liveSessionActive("s1"); has || !known {
		t.Fatalf("got (%v,%v), want (false,true)", has, known)
	}
	if m.kills != 0 || !s.hasLiveSessionTracked("s1") {
		t.Fatal("consulta não pode mexer no registro nem no processo (quem decide é o roteador)")
	}

	s.forgetEnded("s1")
	if m.kills != 1 || s.hasLiveSessionTracked("s1") {
		t.Errorf("kills=%d: encerrada pelo servidor e sem outra sessão, o processo SYSTEM tem que ser encerrado", m.kills)
	}
	if !s.owns("s1") {
		t.Error("sessão esquecida vai pra ended (stop atrasado do servidor vira no-op)")
	}
	if _, known := s.liveSessionActive("s1"); known {
		t.Error("sessão que não está mais no registro: nada a concluir")
	}
}

func (s *systemCompanionState) hasLiveSessionTracked(sid string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.sessions[sid]
	return ok
}

// Sessão que saiu do companion por troca (4003) ou stop local não é marcada
// como encerrada pelo servidor -- segue viva em outro lugar.
func TestLiveSessionStatusEndedByServerOnly(t *testing.T) {
	origLoop := runLiveSessionLoopFn
	t.Cleanup(func() {
		runLiveSessionLoopFn = origLoop
		liveSessionsMu.Lock()
		liveSessionsEndedByServer = map[string]time.Time{}
		liveSessionsMu.Unlock()
	})
	cases := []struct {
		name string
		code int
		want *bool
	}{
		{"4004 sessão encerrada", 4004, func() *bool { b := false; return &b }()},
		{"4003 trocada pelo outro companion", liveCloseStale, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sid := fmt.Sprintf("st-%d", c.code)
			runLiveSessionLoopFn = func(sessionID, _, _ string, _ <-chan struct{}, _ bool) bool {
				recordLiveSessionCloseCode(sessionID, c.code)
				return true
			}
			runLiveSessionWithReconnect(sid, "ws://x", "normal", make(chan struct{}), false)
			got := liveSessionStatus(sid)
			if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
				t.Errorf("status = %v, want %v", got, c.want)
			}
		})
	}
	if got := liveSessionStatus("nunca-existiu"); got != nil {
		t.Errorf("sessão desconhecida: status %v, want nil", *got)
	}
}

func TestLiveRouterReconcileForgetsAndRoutesByOwner(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	f.ended = map[string]bool{"sys": true}
	var h liveHandoffState
	h.track(handoffMsg("sys"), ownerSystem, 0, t0)
	h.track(handoffMsg("usr"), ownerUser, 1, t0)
	h.reconcile(f.env())
	if ownerOf(&h, "sys") != -1 || len(f.forgotten) != 1 || f.forgotten[0] != "sys" {
		t.Errorf("rota SYSTEM encerrada: owner=%v forgotten=%v", ownerOf(&h, "sys"), f.forgotten)
	}
	seen := map[liveOwner]bool{}
	for _, o := range f.asked {
		seen[o] = true
	}
	if !seen[ownerSystem] || !seen[ownerUser] {
		t.Errorf("tem que perguntar a cada dono, perguntados %v", f.asked)
	}
}

func TestLiveRouterReconcileSkipsDeadUserCompanion(t *testing.T) {
	t0 := time.Date(2026, 12, 21, 22, 0, 0, 0, time.UTC)
	f := newFakeLiveEnv()
	var h liveHandoffState
	h.track(handoffMsg("s1"), ownerUser, 1, t0)
	f.alive = false
	h.reconcile(f.env())
	f.alive, f.gen = true, 2 // relançado: geração nova
	h.reconcile(f.env())
	if f.queries != 0 {
		t.Errorf("perguntas = %d: companion do usuário morto/relançado não é consultado (pipe esperaria o timeout)", f.queries)
	}
}

func TestSystemCompanionLiveSessionActivePipeError(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	if err := s.handoffLiveSession(handoffMsg("s1"), func() bool { return true }); err != nil {
		t.Fatal(err)
	}
	m.pipeErr = errors.New("pipe fora")
	if _, known := s.liveSessionActive("s1"); known {
		t.Error("pipe falhou: resposta tem que ser desconhecida")
	}
	if m.kills != 0 || !s.owns("s1") {
		t.Error("pipe falhou: não pode tirar a sessão nem encerrar o processo")
	}
}

// remoteUserAgent: usuário trabalhando por RDP na sessão 1 (companion dele
// vivo lá) e o console na sessão 2, parado na tela de login -- DANIELA-ESC,
// 23/12/2026.
func remoteUserAgent(t *testing.T, state wtsSessionState, locked map[uint32]bool) *Agent {
	t.Helper()
	m := mockSystemCompanion(t)
	m.console = 2
	isCompanionAliveFn = func(windows.Handle) bool { return true }
	origEnum, origLock := enumerateSessionsFn, sessionLockStateFn
	t.Cleanup(func() { enumerateSessionsFn, sessionLockStateFn = origEnum, origLock })
	enumerateSessionsFn = func() ([]sessionInfo, error) {
		return []sessionInfo{{ID: 1, State: state, WinStationName: "RDP-Tcp#54"}, {ID: 2, State: wtsStateConnected, WinStationName: "Console"}}, nil
	}
	sessionLockStateFn = func(sid uint32) (bool, bool) { return locked[sid], true }
	a := newTestAgent("https://exemplo.test")
	a.companionSession.Store(1)
	return a
}

func TestScreenLockStateFollowsUserSession(t *testing.T) {
	consoleLockedOnly := map[uint32]bool{2: true}
	t.Run("usuário ativo por RDP: vale a sessão dele, não o console", func(t *testing.T) {
		a := remoteUserAgent(t, wtsStateActive, consoleLockedOnly)
		if locked, known := a.screenLockState(); locked || !known {
			t.Errorf("locked=%v known=%v, want desbloqueada", locked, known)
		}
	})
	t.Run("sessão RDP bloqueada conta como bloqueada", func(t *testing.T) {
		a := remoteUserAgent(t, wtsStateActive, map[uint32]bool{1: true, 2: true})
		if locked, _ := a.screenLockState(); !locked {
			t.Error("want bloqueada")
		}
	})
	t.Run("RDP desconectado: vale o console", func(t *testing.T) {
		a := remoteUserAgent(t, wtsStateDisconnected, consoleLockedOnly)
		if locked, _ := a.screenLockState(); !locked {
			t.Error("want o estado do console (bloqueado)")
		}
	})
	t.Run("companion do usuário morto: vale o console", func(t *testing.T) {
		a := remoteUserAgent(t, wtsStateActive, consoleLockedOnly)
		isCompanionAliveFn = func(windows.Handle) bool { return false }
		if locked, _ := a.screenLockState(); !locked {
			t.Error("want o estado do console (bloqueado)")
		}
	})
	t.Run("erro ao listar sessões: vale o console", func(t *testing.T) {
		a := remoteUserAgent(t, wtsStateActive, consoleLockedOnly)
		enumerateSessionsFn = func() ([]sessionInfo, error) { return nil, errors.New("WTS fora") }
		if locked, _ := a.screenLockState(); !locked {
			t.Error("want o estado do console (bloqueado)")
		}
	})
}

func TestHandleStartLiveSessionRemoteDesktopUser(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	a := remoteUserAgent(t, wtsStateActive, map[uint32]bool{2: true})
	orig := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = orig })
	userStarts := 0
	sendPipeRequestFn = func(msg pipeMessage, _ time.Duration) (pipeMessage, error) {
		userStarts++
		return pipeMessage{RequestID: msg.RequestID}, nil
	}

	out, err := a.handleStartLiveSession(startCmd("s1"))
	if err != nil || strings.Contains(out, "SYSTEM") || userStarts != 1 {
		t.Fatalf("out=%q err=%v userStarts=%d, want companion do usuário", out, err, userStarts)
	}
	if r := a.liveHandoff.routes["s1"]; r == nil || r.owner != ownerUser {
		t.Fatalf("registro = %+v, want dono usuário", r)
	}
	a.liveHandoff.tick(a.liveEnv(), time.Now())
	if r := a.liveHandoff.routes["s1"]; r == nil || r.owner != ownerUser {
		t.Errorf("roteador moveu pro console: %+v", r)
	}
}
