package main

import (
	"errors"
	"fmt"
	"net"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Companion SYSTEM (21/12/2026) — captura da tela de login/bloqueio sem
// ninguém logado. Antes o PRÓPRIO SERVIÇO capturava (modo session-zero),
// mas o serviço vive na sessão 0, que não tem display desde o Vista: a
// "WinSta0" que ele abria era a da sessão 0, e a imagem vinha preta sem
// erro nenhum (estudo em docs/superpowers/specs/2026-12-21-meshagent-winlogon-estudo.md,
// mesma técnica do MeshAgent, Apache 2.0 — só a ideia, nenhum código copiado).
//
// Agora o serviço lança "<exe> --companion --system-session" com o PRÓPRIO
// token SYSTEM duplicado e movido pra sessão do console (TokenSessionId).
// Esse processo é SYSTEM mas vive na sessão do monitor, então a captura
// GDI + OpenInputDesktop (withActiveDesktop) enxerga Winlogon/Default/
// Screen-saver de verdade. Só existe enquanto houver sessão de Acesso
// Remoto aberta e só atende start/stop-live-session.

const (
	systemSessionFlag = "--system-session"
	systemPipeName    = `\\.\pipe\DelirioCompanionSys`
	// systemCompanionPipeWait: o companion precisa nascer, carregar config e
	// abrir a pipe antes do 1o pedido -- sendPipeRequest já faz retry de dial.
	systemCompanionPipeWait = 8 * time.Second
	// systemCompanionIdleExit: sem nenhuma sessão ao vivo por este tempo, o
	// companion SYSTEM sai sozinho (rede de segurança caso o stop não chegue,
	// ex.: sessão caiu por erro de WS). Processo SYSTEM não fica sobrando.
	systemCompanionIdleExit = 60 * time.Second
	systemCompanionIdleTick = 5 * time.Second
	// invalidConsoleSession: WTSGetActiveConsoleSessionId sem sessão no console.
	invalidConsoleSession = 0xFFFFFFFF
)

// companionSystemMode: true neste processo quando ele é o companion SYSTEM.
// Decidido SÓ pelo argv do próprio processo (runCompanion), nunca por campo
// de mensagem da pipe -- mesma regra de confiança do cfg.ServerURL.
var companionSystemMode bool

func isSystemSessionMode(args []string) bool {
	for _, a := range args {
		if a == systemSessionFlag {
			return true
		}
	}
	return false
}

// systemModeAllows: no modo SYSTEM, só a sessão ao vivo passa (lista
// fechada -- tipo novo de mensagem nasce bloqueado aqui por padrão).
func systemModeAllows(msgType string) bool {
	if !companionSystemMode {
		return true
	}
	switch msgType {
	case "start-live-session", "stop-live-session", "live-session-active":
		return true
	}
	return false
}

// activePipeName: a pipe que ESTE processo companion serve.
func activePipeName() string {
	if companionSystemMode {
		return systemPipeName
	}
	return pipeName
}

// launchSystemCompanion lança o companion SYSTEM na sessão do console.
// Exige SeTcbPrivilege (LocalSystem tem) pro SetTokenInformation(TokenSessionId).
// Não testável em CI (precisa do serviço rodando como SYSTEM) -- validar ao
// vivo na AUXILIAR-ASS conforme o plano do gate.
func launchSystemCompanion(sessionID uint32) (companionPID uint32, companionHandle windows.Handle, companionJob windows.Handle, err error) {

	var selfToken windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_DUPLICATE|windows.TOKEN_QUERY, &selfToken); err != nil {
		return 0, 0, 0, fmt.Errorf("OpenProcessToken (token do serviço): %w", err)
	}
	defer selfToken.Close() //nolint:errcheck

	var primaryToken windows.Token
	if err := windows.DuplicateTokenEx(
		selfToken, tokenAccessForCreateProcessAsUser, nil,
		windows.SecurityImpersonation, windows.TokenPrimary, &primaryToken,
	); err != nil {
		return 0, 0, 0, fmt.Errorf("DuplicateTokenEx (SYSTEM): %w", err)
	}
	defer primaryToken.Close() //nolint:errcheck

	if err := windows.SetTokenInformation(primaryToken, windows.TokenSessionId,
		(*byte)(unsafe.Pointer(&sessionID)), uint32(unsafe.Sizeof(sessionID))); err != nil {
		return 0, 0, 0, fmt.Errorf("SetTokenInformation(TokenSessionId=%d): %w", sessionID, err)
	}

	// Winlogon como desktop inicial: é o caso de uso (ninguém logado). Se
	// houver usuário, withActiveDesktop reanexa à desktop de input a cada frame.
	pid, handle, job, err := spawnCompanionProcess(primaryToken, " "+systemSessionFlag, `winsta0\Winlogon`, true)
	if err != nil {
		return 0, 0, 0, err
	}
	if job == 0 {
		// Sem o Job Object, o processo SYSTEM sobreviveria a um crash do
		// serviço -- aqui isso é fatal (no companion de usuário é só WARN).
		killSystemCompanion(handle, 0)
		return 0, 0, 0, errors.New("companion SYSTEM sem Job Object (AssignProcessToJobObject falhou) -- abortado")
	}
	return pid, handle, job, nil
}

// consoleSessionID: sessão física do monitor (0xFFFFFFFF = nenhuma, ex.:
// transição de sessão em andamento).
func consoleSessionID() (uint32, error) {
	id := windows.WTSGetActiveConsoleSessionId()
	if id == invalidConsoleSession {
		return 0, errors.New("nenhuma sessão no console (WTSGetActiveConsoleSessionId = 0xFFFFFFFF)")
	}
	return id, nil
}

// consoleHasLoggedUser: WTSQueryUserToken só funciona com usuário logado na
// sessão. Com usuário logado o caminho certo é o companion DELE (input e
// arquivos como o usuário, não SYSTEM) -- o companion SYSTEM é só pra tela
// de login.
//
// Fail-closed: só ERROR_NO_TOKEN significa "ninguém logado". Qualquer outro
// erro (privilégio, RPC, WTS subindo no boot) devolve erro e o start é
// recusado, em vez de arriscar SYSTEM na área de trabalho de alguém.
func consoleHasLoggedUser(sessionID uint32) (bool, error) {
	var tok windows.Token
	err := windows.WTSQueryUserToken(sessionID, &tok)
	if err == nil {
		_ = tok.Close()
		return true, nil
	}
	if errors.Is(err, windows.ERROR_NO_TOKEN) {
		return false, nil
	}
	return false, fmt.Errorf("WTSQueryUserToken(sessão %d): %w", sessionID, err)
}

// launchSystemCompanionFn / sendSystemPipeRequestFn: mockáveis em teste.
var (
	launchSystemCompanionFn = launchSystemCompanion
	sendSystemPipeRequestFn = sendSystemPipeRequest
	consoleSessionIDFn      = consoleSessionID
	consoleHasLoggedUserFn  = consoleHasLoggedUser
)

// sendSystemPipeRequest manda msg pro companion SYSTEM e só aceita a conexão
// se quem serve a pipe for o processo que o serviço lançou (expectedPID):
// um processo que criasse \\.\pipe\DelirioCompanionSys antes ("pipe
// squatting") receberia o CompanionToken da sessão.
func sendSystemPipeRequest(msg pipeMessage, timeout time.Duration, expectedPID uint32) (pipeMessage, error) {
	return sendPipeRequestOn(systemPipeName, msg, timeout, func(conn net.Conn) error {
		return verifyPipeServerPID(conn, expectedPID)
	})
}

func verifyPipeServerPID(conn net.Conn, expectedPID uint32) error {
	fdConn, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return errors.New("conexão da pipe sem handle nativo -- não dá pra conferir o servidor")
	}
	var serverPID uint32
	if err := windows.GetNamedPipeServerProcessId(windows.Handle(fdConn.Fd()), &serverPID); err != nil {
		return fmt.Errorf("GetNamedPipeServerProcessId: %w", err)
	}
	if serverPID != expectedPID {
		return fmt.Errorf("pipe %s servida pelo PID %d, esperado %d (companion SYSTEM) -- recusado", systemPipeName, serverPID, expectedPID)
	}
	return nil
}

// systemCompanionState: processo + job do companion SYSTEM e as sessões ao
// vivo que estão nele. Separado do companion de usuário (companionHandle/
// companionJob no Agent), pra sessionWatchTick nunca matá-lo quando alguém
// loga -- a sessão aberta na tela de login segue sozinha pra área de trabalho.
//
// mu fica travado durante o lançamento e o 1o pedido pela pipe (até ~8s):
// aceitável porque os comandos do serviço já são processados em sequência
// (handleCommand) e isso evita lançamento duplo sem um estado "starting".
type systemCompanionState struct {
	mu             sync.Mutex
	pid            uint32
	handle         windows.Handle
	job            windows.Handle
	consoleSession uint32 // sessão do console em que o processo foi lançado
	sessions       map[string]struct{}
	// ended: sessões que morreram junto com um processo encerrado (stop que
	// falhou, troca de console, relançamento). O stop que o servidor manda
	// depois pra elas responde OK aqui, em vez de cair na pipe do companion
	// de usuário e virar falha falsa no dashboard.
	ended map[string]struct{}
}

// logGoneLocked registra por que o companion SYSTEM atual vai ser
// descartado: processo saiu (com o código de saída -- 0x40010004 é o
// encerramento forçado do Windows no logoff/desligamento) ou o console mudou
// de sessão. Diagnóstico do reinício (21/12/2026): o 1º companion lançado no
// logoff morria antes do 1º quadro, sem log nenhum dele mesmo.
func (s *systemCompanionState) logGoneLocked(console uint32) {
	if s.handle == 0 {
		return
	}
	if !isCompanionAliveFn(s.handle) {
		logInfo(fmt.Sprintf("companion SYSTEM (PID %d) saiu: %s", s.pid, systemCompanionExitDescFn(s.handle)))
		return
	}
	if console != s.consoleSession {
		logInfo(fmt.Sprintf("companion SYSTEM (PID %d) ficou na sessão %d, console agora na sessão %d -- descartado", s.pid, s.consoleSession, console))
	}
}

// systemCompanionExitDescFn: mockável (handles falsos em teste).
var systemCompanionExitDescFn = systemCompanionExitDesc

func systemCompanionExitDesc(h windows.Handle) string {
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return fmt.Sprintf("código de saída ilegível (%v)", err)
	}
	return fmt.Sprintf("código de saída 0x%X", code)
}

// maxEndedSessions: teto do conjunto ended (stop que nunca chega não pode
// crescer o mapa pra sempre).
const maxEndedSessions = 64

// ensure devolve o PID do companion SYSTEM vivo, lançando um se preciso.
// Chamar com mu travado.
func (s *systemCompanionState) ensureLocked(consoleSession uint32) (uint32, error) {
	// Vivo E na sessão que hoje está no console. Troca rápida de usuário
	// move o console pra outra sessão: o processo antigo veria tela preta.
	if s.handle != 0 && isCompanionAliveFn(s.handle) && s.consoleSession == consoleSession {
		return s.pid, nil
	}
	s.logGoneLocked(consoleSession)
	s.terminateLocked() // morto, ou na sessão errada: fecha/mata
	pid, handle, job, err := launchSystemCompanionFn(consoleSession)
	if err != nil {
		return 0, err
	}
	s.pid, s.handle, s.job, s.consoleSession = pid, handle, job, consoleSession
	s.sessions = map[string]struct{}{}
	logInfo(fmt.Sprintf("companion SYSTEM lançado na sessão do console (PID %d)", pid))
	return pid, nil
}

// terminateLocked mata o companion SYSTEM (se houver) e esquece as sessões.
func (s *systemCompanionState) terminateLocked() {
	if s.handle != 0 || s.job != 0 {
		killSystemCompanionFn(s.handle, s.job)
	}
	if len(s.sessions) > 0 {
		if s.ended == nil || len(s.ended)+len(s.sessions) > maxEndedSessions {
			s.ended = map[string]struct{}{}
		}
		for sid := range s.sessions {
			s.ended[sid] = struct{}{}
		}
	}
	s.pid, s.handle, s.job, s.consoleSession = 0, 0, 0, 0
	s.sessions = nil
}

// killSystemCompanionFn: mockável em teste (handles falsos não podem chegar
// no CloseHandle real -- fechariam um handle de verdade do processo de teste).
var killSystemCompanionFn = killSystemCompanion

// killSystemCompanion: mesma ordem de terminateCompanion -- TerminateProcess
// antes de fechar o job (fechar o job primeiro já mata via KILL_ON_JOB_CLOSE
// e o TerminateProcess seguinte falharia com ACCESS_DENIED, WARN falso).
func killSystemCompanion(handle, job windows.Handle) {
	if handle != 0 {
		if isCompanionAlive(handle) {
			if err := windows.TerminateProcess(handle, 1); err != nil {
				logWarn(fmt.Sprintf("companion SYSTEM: TerminateProcess falhou: %v", err))
			}
			_, _ = windows.WaitForSingleObject(handle, uint32(terminateCompanionWaitTimeout.Milliseconds()))
		}
		_ = windows.CloseHandle(handle)
	}
	if job != 0 {
		_ = windows.CloseHandle(job)
	}
}

func (s *systemCompanionState) terminate() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.terminateLocked()
}

// owns: a sessão ao vivo sessionID foi aberta no companion SYSTEM?
func (s *systemCompanionState) owns(sessionID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.sessions[sessionID]; ok {
		return true
	}
	_, ended := s.ended[sessionID]
	return ended
}

// hasLiveSession: a sessão está no companion SYSTEM, o processo dele está
// vivo e na sessão do Windows que está no console. Processo morto, ou preso
// numa sessão que saiu do console (logoff sem reinício: sem console próprio
// ele não morre com a sessão velha, que fica zumbi enquanto ele existir), é
// fechado aqui e as sessões vão pra ended -- o roteador
// (livehandoff_windows.go) reabre a sessão onde ela deve ficar.
func (s *systemCompanionState) hasLiveSession(sessionID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.sessions[sessionID]; !ok {
		return false
	}
	console, err := consoleSessionIDFn()
	movedAway := err == nil && console != s.consoleSession
	if movedAway || s.handle == 0 || !isCompanionAliveFn(s.handle) {
		if !movedAway {
			console = s.consoleSession
		}
		s.logGoneLocked(console)
		s.terminateLocked()
		return false
	}
	return true
}

// liveSessionActive pergunta ao processo SYSTEM se a sessão ainda roda lá
// (a goroutine dela acaba sozinha quando o servidor encerra a sessão ou a
// reconexão desiste, sem o serviço saber). Só consulta. known=false: não
// deu pra perguntar ou a resposta não conclui nada (ver liveSessionStatus).
func (s *systemCompanionState) liveSessionActive(sessionID string) (active, known bool) {
	s.mu.Lock()
	_, tracked := s.sessions[sessionID]
	pid, alive := s.pid, s.handle != 0 && isCompanionAliveFn(s.handle)
	s.mu.Unlock()
	if !tracked || !alive {
		return false, false // hasLiveSession já cuida de processo morto
	}
	resp, err := sendSystemPipeRequestFn(pipeMessage{
		Type: "live-session-active", RequestID: generateUUID(), SessionID: sessionID,
	}, liveSessionQueryTimeout, pid)
	if err != nil || resp.Active == nil {
		return false, false
	}
	return *resp.Active, true
}

// forgetEnded: o roteador confirmou que o servidor encerrou a sessão. Sai
// do registro (stop atrasado vira no-op via ended) e o processo é encerrado
// se ficou sem nenhuma. sessionId é por sessão do dashboard, nunca reusado.
func (s *systemCompanionState) forgetEnded(sessionID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.sessions[sessionID]; !ok {
		return
	}
	delete(s.sessions, sessionID)
	if s.ended == nil {
		s.ended = map[string]struct{}{}
	}
	s.ended[sessionID] = struct{}{}
	if len(s.sessions) == 0 {
		s.terminateLocked()
	}
}

// startLiveSession abre a sessão ao vivo no companion SYSTEM (lança se preciso).
func (s *systemCompanionState) startLiveSession(msg pipeMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	console, err := consoleSessionIDFn()
	if err != nil {
		return err
	}
	logged, err := consoleHasLoggedUserFn(console)
	if err != nil {
		return fmt.Errorf("não deu pra confirmar se há usuário logado no console: %w", err)
	}
	if logged {
		// Companion de usuário morto/em backoff com alguém logado: não cair
		// no SYSTEM (input e arquivos rodariam como SYSTEM na área de
		// trabalho do usuário). sessionWatchTick relança o dele em segundos.
		return errors.New("há usuário logado no console mas o companion dele não está ativo -- tente de novo em alguns segundos")
	}
	return s.startLocked(console, msg, false)
}

// handoffLiveSession abre no companion SYSTEM uma sessão que vem do companion
// do usuário (máquina bloqueou, ou ele morreu no logoff/reinício -- ver
// livehandoff_windows.go). Com usuário logado no console, no lugar da recusa
// de startLiveSession vai RequireWinlogon: o companion SYSTEM só aceita com
// a desktop Winlogon ativa e a sessão bloqueada ou saindo/desligando, barra
// input fora dela e encerra se a área de trabalho ficar na tela -- nunca
// assume a área de trabalho do usuário. Sem usuário logado (logoff já
// terminou: tela de login) é a mesma situação de startLiveSession.
// Falha NÃO derruba o processo SYSTEM (keepOnFailure): a troca é tentada de
// novo com backoff e relançar o processo a cada tentativa seria churn; sem
// sessões ele sai sozinho por idle (systemCompanionIdleExit).
func (s *systemCompanionState) handoffLiveSession(msg pipeMessage, stillPending func() bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	// Com s.mu: um stop que chegou enquanto esta troca esperava a vez já
	// fez untrack (antes de owns(), que também precisa de s.mu).
	if !stillPending() {
		return errLiveHandoffCancelled
	}
	console, err := consoleSessionIDFn()
	if err != nil {
		return err
	}
	logged, err := consoleHasLoggedUserFn(console)
	if err != nil {
		return fmt.Errorf("não deu pra confirmar se há usuário logado no console: %w", err)
	}
	msg.RequestID = generateUUID()
	if msg.AdminControl {
		// Controle de janela elevada na área de trabalho do usuário logado:
		// não é tela de login/bloqueio, então SEM RequireWinlogon (o gate é o
		// systemAdminInputAllowed, que libera Default/Winlogon). Só faz sentido
		// com usuário logado no console.
		if !logged {
			return errors.New("adminControl sem usuário logado no console -- ignorado")
		}
		msg.RequireWinlogon = false
	} else {
		msg.RequireWinlogon = logged
	}
	return s.startLocked(console, msg, true)
}

// startLocked lança/reusa o companion SYSTEM e manda a sessão pela pipe.
// Chamado com s.mu travado.
func (s *systemCompanionState) startLocked(console uint32, msg pipeMessage, keepOnFailure bool) error {
	pid, err := s.ensureLocked(console)
	if err != nil {
		return fmt.Errorf("lançar companion SYSTEM: %w", err)
	}
	resp, err := sendSystemPipeRequestFn(msg, systemCompanionPipeWait, pid)
	if err == nil && resp.Error != "" {
		err = errors.New(resp.Error)
	}
	if keepOnFailure && isLiveSessionAlreadyActive(err) {
		err = nil // troca: o SYSTEM já tem a sessão (ex.: timeout depois de aceitar)
	}
	if err != nil {
		if len(s.sessions) == 0 && !keepOnFailure {
			s.terminateLocked() // nenhuma sessão nele: não deixa SYSTEM sobrando
		}
		return err
	}
	s.sessions[msg.SessionID] = struct{}{}
	return nil
}

// stopLiveSession encerra a sessão no companion SYSTEM; sem sessões
// restantes, mata o processo.
func (s *systemCompanionState) stopLiveSession(sessionID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ended := s.ended[sessionID]; ended {
		delete(s.ended, sessionID) // já morreu junto com o processo
		return
	}
	if _, ok := s.sessions[sessionID]; !ok {
		return
	}
	delete(s.sessions, sessionID)
	stopFailed := false
	if s.handle != 0 && isCompanionAliveFn(s.handle) {
		_, err := sendSystemPipeRequestFn(pipeMessage{
			Type: "stop-live-session", RequestID: generateUUID(), SessionID: sessionID,
		}, pipeHandlerDeadline, s.pid)
		if err != nil {
			logWarn(fmt.Sprintf("companion SYSTEM: stop-live-session falhou (%v) -- processo será encerrado", err))
			stopFailed = true
		}
	}
	// Stop não confirmado: a sessão poderia seguir transmitindo como SYSTEM
	// sem registro aqui. Mata o processo (as outras sessões caem e o
	// dashboard reconecta).
	if len(s.sessions) == 0 || stopFailed {
		s.terminateLocked()
	}
}

// systemCompanionIdleWatch roda NO companion SYSTEM: sai do processo depois
// de systemCompanionIdleExit sem nenhuma sessão ao vivo ativa.
func systemCompanionIdleWatch(stopCh <-chan struct{}, exit func(), tick, idle time.Duration) {
	ticker := time.NewTicker(tick)
	defer ticker.Stop()
	idleSince := time.Now()
	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			// Decide E sai com liveSessionsMu travado: um start-live-session
			// chegando nesse instante espera o lock e morre junto (o serviço
			// recebe erro de pipe e relança) em vez de ser aceito e perdido.
			liveSessionsMu.Lock()
			if len(liveSessions) > 0 {
				liveSessionsMu.Unlock()
				idleSince = time.Now()
				continue
			}
			if time.Since(idleSince) >= idle {
				logInfo("companion SYSTEM: sem sessão ao vivo, encerrando")
				exit()
				liveSessionsMu.Unlock()
				return
			}
			liveSessionsMu.Unlock()
		}
	}
}

// systemModeAllowsInput: mensagens do WebSocket /live aceitas no companion
// SYSTEM -- lista fechada. Mouse/teclado (dispatchLiveSessionInput) passam
// sempre; de resto só travar/destravar input local e colar texto. Arquivo
// (upload/download/listagem), seletor de pasta (SHBrowseForFolder = diálogo
// de shell como SYSTEM na tela, porta pra explorer/cmd como SYSTEM) e
// leitura de clipboard ficam de fora.
func systemModeAllowsInput(msgType string) bool {
	if !companionSystemMode {
		return true
	}
	switch msgType {
	case "lock-local-input", "unlock-local-input", "clipboard-paste":
		return true
	}
	return false
}
