package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

const fakeSystemCompanionPID = 4242

type sentSystemMsg struct {
	msg         pipeMessage
	expectedPID uint32
}

// systemCompanionMocks: lançamento/pipe/kill do companion SYSTEM sem tocar no
// Windows de verdade. Handles falsos (nunca chegam a CloseHandle real).
type systemCompanionMocks struct {
	launches          int
	launchErr         error
	sent              []sentSystemMsg
	pipeErr           error
	respError         string
	kills             int
	alive             bool
	console           uint32
	userOn            bool
	userErr           error
	lastLaunchSession uint32
}

func mockSystemCompanion(t *testing.T) *systemCompanionMocks {
	t.Helper()
	m := &systemCompanionMocks{alive: true, console: 1}

	origLaunch, origSend, origKill, origAlive := launchSystemCompanionFn, sendSystemPipeRequestFn, killSystemCompanionFn, isCompanionAliveFn
	origConsole, origUser := consoleSessionIDFn, consoleHasLoggedUserFn
	t.Cleanup(func() {
		launchSystemCompanionFn, sendSystemPipeRequestFn, killSystemCompanionFn, isCompanionAliveFn = origLaunch, origSend, origKill, origAlive
		consoleSessionIDFn, consoleHasLoggedUserFn = origConsole, origUser
	})
	consoleSessionIDFn = func() (uint32, error) { return m.console, nil }
	consoleHasLoggedUserFn = func(uint32) (bool, error) { return m.userOn, m.userErr }

	launchSystemCompanionFn = func(sessionID uint32) (uint32, windows.Handle, windows.Handle, error) {
		m.launches++
		m.lastLaunchSession = sessionID
		if m.launchErr != nil {
			return 0, 0, 0, m.launchErr
		}
		return fakeSystemCompanionPID, windows.Handle(0xBEEF), windows.Handle(0xCAFE), nil
	}
	sendSystemPipeRequestFn = func(msg pipeMessage, timeout time.Duration, expectedPID uint32) (pipeMessage, error) {
		m.sent = append(m.sent, sentSystemMsg{msg: msg, expectedPID: expectedPID})
		if m.pipeErr != nil {
			return pipeMessage{}, m.pipeErr
		}
		return pipeMessage{RequestID: msg.RequestID, Error: m.respError}, nil
	}
	killSystemCompanionFn = func(handle, job windows.Handle) { m.kills++ }
	// handle 0 = companion de usuário (hasLiveCompanion) sempre morto aqui;
	// handle falso do SYSTEM segue m.alive.
	isCompanionAliveFn = func(h windows.Handle) bool { return h != 0 && m.alive }
	return m
}

func TestIsSystemSessionMode(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want bool
	}{
		{"sem flag", []string{"agent.exe", "--companion"}, false},
		{"com flag", []string{"agent.exe", "--companion", "--system-session"}, true},
		{"flag parecida não vale", []string{"agent.exe", "--companion", "--system-session=1"}, false},
		{"vazio", nil, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := isSystemSessionMode(c.args); got != c.want {
				t.Errorf("isSystemSessionMode(%v) = %v, want %v", c.args, got, c.want)
			}
		})
	}
}

func setSystemModeForTest(t *testing.T, on bool) {
	t.Helper()
	orig := companionSystemMode
	companionSystemMode = on
	t.Cleanup(func() { companionSystemMode = orig })
}

func TestActivePipeNameAndSDDLPerMode(t *testing.T) {
	setSystemModeForTest(t, false)
	if activePipeName() != pipeName {
		t.Errorf("modo usuário: pipe %q, want %q", activePipeName(), pipeName)
	}
	sd, err := pipeSecurityDescriptor()
	if err != nil || !strings.Contains(sd, "BA") {
		t.Errorf("modo usuário: SDDL %q err=%v (esperava SID do usuário + BA)", sd, err)
	}

	companionSystemMode = true
	if activePipeName() != systemPipeName {
		t.Errorf("modo SYSTEM: pipe %q, want %q", activePipeName(), systemPipeName)
	}
	sd, err = pipeSecurityDescriptor()
	if err != nil {
		t.Fatalf("modo SYSTEM: erro %v", err)
	}
	if sd != "D:P(A;;GA;;;SY)" {
		t.Errorf("modo SYSTEM: SDDL %q, want só SYSTEM (sem BA: contas de loja são admin)", sd)
	}
}

// Companion SYSTEM só atende start/stop-live-session: screenshot avulso (e
// qualquer tipo futuro) é recusado sem executar nada.
func TestHandleCompanionPipeMessageSystemModeWhitelist(t *testing.T) {
	setSystemModeForTest(t, true)
	cfg := &Config{ServerURL: "https://exemplo.test"}
	for _, typ := range []string{"capture-screenshot", "file-transfer", "clipboard-set", ""} {
		resp := handleCompanionPipeMessage(pipeMessage{Type: typ, RequestID: "r1"}, cfg)
		if resp.Error == "" || !strings.Contains(resp.Error, "companion SYSTEM") {
			t.Errorf("tipo %q deveria ser recusado no modo SYSTEM, resposta %+v", typ, resp)
		}
		if resp.RequestID != "r1" {
			t.Errorf("RequestID não ecoado: %+v", resp)
		}
	}
}

// No modo SYSTEM a sessão sobe com sessionZero=true (reanexa à desktop de
// input a cada frame: Winlogon/Default/Screen-saver) e com o ServerURL do
// config local, nunca da mensagem.
func TestHandleCompanionPipeMessageSystemModeStartsSessionZero(t *testing.T) {
	setSystemModeForTest(t, true)
	origStart := startLiveSessionFn
	t.Cleanup(func() { startLiveSessionFn = origStart })
	var gotZero bool
	var gotURL string
	startLiveSessionFn = func(sessionID, mode, companionToken, serverURL string, sessionZero bool) bool {
		gotZero, gotURL = sessionZero, serverURL
		return true
	}
	resp := handleCompanionPipeMessage(pipeMessage{Type: "start-live-session", RequestID: "r1", SessionID: "s1"}, &Config{ServerURL: "https://real.test"})
	if resp.Error != "" {
		t.Fatalf("erro inesperado: %s", resp.Error)
	}
	if !gotZero {
		t.Error("modo SYSTEM deveria iniciar a sessão com sessionZero=true")
	}
	if gotURL != "https://real.test" {
		t.Errorf("serverURL = %q, want o do config local", gotURL)
	}

	// Modo usuário continua sessionZero=false (sem regressão).
	companionSystemMode = false
	gotZero = true
	_ = handleCompanionPipeMessage(pipeMessage{Type: "start-live-session", RequestID: "r2", SessionID: "s2"}, &Config{ServerURL: "https://real.test"})
	if gotZero {
		t.Error("modo usuário deveria iniciar com sessionZero=false")
	}
}

func TestSystemCompanionStartLaunchFailure(t *testing.T) {
	m := mockSystemCompanion(t)
	m.launchErr = errors.New("SetTokenInformation: acesso negado")
	var s systemCompanionState
	err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s1"})
	if err == nil || !strings.Contains(err.Error(), "acesso negado") {
		t.Fatalf("esperava erro do lançamento, veio %v", err)
	}
	if len(m.sent) != 0 {
		t.Error("não deveria mandar nada na pipe se o lançamento falhou")
	}
	if s.owns("s1") {
		t.Error("sessão não pode ficar registrada")
	}
}

// Pipe não sobe a tempo / PID divergente (pipe squatting): erro e processo
// encerrado, sem órfão SYSTEM.
func TestSystemCompanionStartPipeFailureKillsProcess(t *testing.T) {
	m := mockSystemCompanion(t)
	m.pipeErr = errors.New("pipe servida pelo PID 666, esperado 4242")
	var s systemCompanionState
	if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s1"}); err == nil {
		t.Fatal("esperava erro")
	}
	if m.kills != 1 {
		t.Errorf("kills = %d, want 1", m.kills)
	}
}

// Segunda sessão reusa o mesmo processo; stop da 1a mantém vivo, stop da
// última encerra.
func TestSystemCompanionReuseAndStopLifecycle(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	for _, sid := range []string{"s1", "s2"} {
		if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: sid}); err != nil {
			t.Fatalf("start %s: %v", sid, err)
		}
	}
	if m.launches != 1 {
		t.Fatalf("launches = %d, want 1 (reuso do processo vivo)", m.launches)
	}

	s.stopLiveSession("s1")
	if m.kills != 0 {
		t.Fatal("ainda há s2 -- processo não pode morrer")
	}
	last := m.sent[len(m.sent)-1]
	if last.msg.Type != "stop-live-session" || last.msg.SessionID != "s1" || last.expectedPID != fakeSystemCompanionPID {
		t.Errorf("stop mandado errado: %+v", last)
	}

	s.stopLiveSession("s2")
	if m.kills != 1 {
		t.Errorf("sem sessões, processo deveria morrer (kills=%d)", m.kills)
	}
	if s.owns("s2") {
		t.Error("s2 deveria ter sido esquecida")
	}

	// stop de sessão desconhecida: nada acontece.
	s.stopLiveSession("nao-existe")
	if m.kills != 1 {
		t.Error("stop de sessão desconhecida não deveria matar nada")
	}
}

// Companion SYSTEM morreu sozinho (idle exit): o próximo start relança.
func TestSystemCompanionRelaunchAfterDeath(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s1"}); err != nil {
		t.Fatal(err)
	}
	m.alive = false
	if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s2"}); err != nil {
		t.Fatal(err)
	}
	if m.launches != 2 {
		t.Errorf("launches = %d, want 2 (relança depois de morto)", m.launches)
	}
	if _, live := s.sessions["s1"]; live {
		t.Error("s1 era do processo morto -- não pode continuar entre as sessões vivas")
	}
	if _, ended := s.ended["s1"]; !ended {
		t.Error("s1 deveria ir pro conjunto ended (stop dela responde OK sem pipe)")
	}
}

func TestHandleStopLiveSessionRoutesToSystemCompanion(t *testing.T) {
	setFeatureLiveAccessEnabled(true)
	t.Cleanup(func() { setFeatureLiveAccessEnabled(false) })
	setFeatureSessionZeroCaptureEnabled(true)
	t.Cleanup(func() { setFeatureSessionZeroCaptureEnabled(false) })
	m := mockSystemCompanion(t)

	origPipe := sendPipeRequestFn
	t.Cleanup(func() { sendPipeRequestFn = origPipe })
	sendPipeRequestFn = func(msg pipeMessage, timeout time.Duration) (pipeMessage, error) {
		t.Fatal("stop de sessão do companion SYSTEM não pode ir pra pipe do usuário")
		return pipeMessage{}, nil
	}

	a := newTestAgent("https://exemplo.test")
	start := Command{ID: "c1", Type: "start-live-session", Params: json.RawMessage(`{"sessionId":"s1"}`)}
	if _, err := a.handleStartLiveSession(start); err != nil {
		t.Fatal(err)
	}
	stop := Command{ID: "c2", Type: "stop-live-session", Params: json.RawMessage(`{"sessionId":"s1"}`)}
	msg, err := a.handleStopLiveSession(stop)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(msg, "companion SYSTEM") {
		t.Errorf("mensagem %q", msg)
	}
	if m.kills != 1 {
		t.Errorf("kills = %d, want 1", m.kills)
	}
}

func TestSystemCompanionIdleWatch(t *testing.T) {
	stopCh := make(chan struct{})
	exited := make(chan struct{})
	go systemCompanionIdleWatch(stopCh, func() { close(exited) }, 10*time.Millisecond, 50*time.Millisecond)
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		close(stopCh)
		t.Fatal("sem sessão ao vivo, deveria sair sozinho")
	}
}

func TestSystemCompanionIdleWatchStaysWithSession(t *testing.T) {
	const sid = "idle-test"
	liveSessionsMu.Lock()
	liveSessions[sid] = &liveSessionHandle{stopCh: make(chan struct{})}
	liveSessionsMu.Unlock()
	t.Cleanup(func() {
		liveSessionsMu.Lock()
		delete(liveSessions, sid)
		liveSessionsMu.Unlock()
	})
	stopCh := make(chan struct{})
	exited := make(chan struct{})
	go systemCompanionIdleWatch(stopCh, func() { close(exited) }, 10*time.Millisecond, 50*time.Millisecond)
	select {
	case <-exited:
		t.Fatal("com sessão ao vivo ativa não pode sair")
	case <-time.After(200 * time.Millisecond):
		close(stopCh)
	}
}

// verifyPipeServerPID numa pipe real: aceita o PID de quem serve (este
// processo) e recusa qualquer outro.
func TestVerifyPipeServerPID(t *testing.T) {
	name := fmt.Sprintf(`\\.\pipe\DelirioTestPID-%d`, os.Getpid())
	l, err := winio.ListenPipe(name, nil)
	if err != nil {
		t.Fatalf("ListenPipe: %v", err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) { time.Sleep(500 * time.Millisecond); c.Close() }(c)
		}
	}()

	timeout := 2 * time.Second
	conn, err := winio.DialPipe(name, &timeout)
	if err != nil {
		t.Fatalf("DialPipe: %v", err)
	}
	defer conn.Close()
	if err := verifyPipeServerPID(conn, uint32(os.Getpid())); err != nil {
		t.Errorf("PID certo recusado: %v", err)
	}

	conn2, err := winio.DialPipe(name, &timeout)
	if err != nil {
		t.Fatalf("DialPipe 2: %v", err)
	}
	defer conn2.Close()
	if err := verifyPipeServerPID(conn2, uint32(os.Getpid())+1); err == nil {
		t.Error("PID errado deveria ser recusado")
	}
}

// Usuário logado no console com companion de usuário fora do ar: nunca cai
// no SYSTEM (input/arquivos rodariam como SYSTEM na área de trabalho dele).
func TestSystemCompanionRefusesWhenUserLoggedIn(t *testing.T) {
	m := mockSystemCompanion(t)
	m.userOn = true
	var s systemCompanionState
	err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s1"})
	if err == nil || !strings.Contains(err.Error(), "usuário logado") {
		t.Fatalf("esperava recusa por usuário logado, veio %v", err)
	}
	if m.launches != 0 {
		t.Error("não deveria lançar companion SYSTEM com usuário logado")
	}
}

// Troca rápida de usuário: o console foi pra outra sessão -- o processo
// antigo (tela preta agora) é morto e um novo nasce na sessão certa.
func TestSystemCompanionRelaunchOnConsoleSessionChange(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s1"}); err != nil {
		t.Fatal(err)
	}
	m.console = 3
	if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s2"}); err != nil {
		t.Fatal(err)
	}
	if m.launches != 2 || m.kills != 1 {
		t.Errorf("launches=%d kills=%d, want 2/1", m.launches, m.kills)
	}
	if m.lastLaunchSession != 3 {
		t.Errorf("lançado na sessão %d, want 3", m.lastLaunchSession)
	}
}

// Stop não confirmado pela pipe com outras sessões ainda abertas: mata o
// processo mesmo assim (a sessão não pode seguir transmitindo sem registro).
func TestSystemCompanionStopFailureKillsEvenWithOtherSessions(t *testing.T) {
	m := mockSystemCompanion(t)
	var s systemCompanionState
	for _, sid := range []string{"s1", "s2"} {
		if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: sid}); err != nil {
			t.Fatal(err)
		}
	}
	m.pipeErr = errors.New("pipe quebrada")
	s.stopLiveSession("s1")
	if m.kills != 1 {
		t.Errorf("kills = %d, want 1", m.kills)
	}
	// s2 morreu junto: o stop que o servidor manda depois responde OK aqui
	// (owns=true), sem ir pra pipe do companion de usuário nem mandar nada.
	if !s.owns("s2") {
		t.Fatal("s2 encerrada deveria continuar reconhecida até o stop chegar")
	}
	sent := len(m.sent)
	s.stopLiveSession("s2")
	if len(m.sent) != sent || m.kills != 1 {
		t.Error("stop de sessão já encerrada não pode mandar nada nem matar de novo")
	}
	if s.owns("s2") {
		t.Error("depois do stop, s2 tem que sumir")
	}
}

// Erro ao consultar o usuário do console (não ERROR_NO_TOKEN) = recusa.
func TestSystemCompanionRefusesWhenUserCheckFails(t *testing.T) {
	m := mockSystemCompanion(t)
	m.userErr = errors.New("RPC indisponível")
	var s systemCompanionState
	if err := s.startLiveSession(pipeMessage{Type: "start-live-session", SessionID: "s1"}); err == nil {
		t.Fatal("esperava recusa (fail-closed)")
	}
	if m.launches != 0 {
		t.Error("não deveria lançar SYSTEM sem confirmar que ninguém está logado")
	}
}

// WebSocket /live no companion SYSTEM: arquivo, seletor de pasta e leitura
// de clipboard nunca executam; mouse/teclado/colar seguem funcionando.
func TestSystemModeInputWhitelist(t *testing.T) {
	setSystemModeForTest(t, true)
	origFT, origBrowse, origDL, origList := applyFileTransferFn, applyBrowseRemoteFolderFn, applyFileDownloadFn, applyListRemoteDirFn
	origPaste, origMove := injectClipboardPasteFn, injectMouseMoveFn
	t.Cleanup(func() {
		applyFileTransferFn, applyBrowseRemoteFolderFn, applyFileDownloadFn, applyListRemoteDirFn = origFT, origBrowse, origDL, origList
		injectClipboardPasteFn, injectMouseMoveFn = origPaste, origMove
	})
	forbidden := func(msg inputMessage, sessionID string, w frameWriter) {
		t.Errorf("operação %q não pode rodar no companion SYSTEM", msg.Type)
	}
	applyFileTransferFn, applyBrowseRemoteFolderFn, applyFileDownloadFn, applyListRemoteDirFn = forbidden, forbidden, forbidden, forbidden
	for _, typ := range []string{"file-transfer", "file-download", "list-remote-dir", "browse-remote-folder", "clipboard-get-file", "clipboard-get-sequence"} {
		dispatchLiveSessionInput(inputMessage{Type: typ}, "s-sys", nil)
	}

	var pasted, moved bool
	injectClipboardPasteFn = func(string) error { pasted = true; return nil }
	injectMouseMoveFn = func(x, y int32) error { moved = true; return nil }
	dispatchLiveSessionInput(inputMessage{Type: "clipboard-paste", Text: "senha"}, "s-sys", nil)
	dispatchLiveSessionInput(inputMessage{Type: "mousemove", X: 10, Y: 10}, "s-sys", nil)
	if !pasted || !moved {
		t.Errorf("colar=%v mouse=%v -- deveriam passar no modo SYSTEM", pasted, moved)
	}

	if !systemModeAllowsInput("lock-local-input") || systemModeAllowsInput("browse-remote-folder") {
		t.Error("lista do modo SYSTEM errada")
	}
	companionSystemMode = false
	if !systemModeAllowsInput("browse-remote-folder") {
		t.Error("modo usuário não pode ser afetado")
	}
}
