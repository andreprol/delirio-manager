package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

// isCompanionMode detecta a flag --companion nos args brutos (chamado antes
// do flag.Parse() principal em main.go, que não reconhece essa flag).
func isCompanionMode(args []string) bool {
	for _, a := range args {
		if a == "--companion" {
			return true
		}
	}
	return false
}

// runCompanion é o entry point do modo companion — roda na sessão
// interativa do usuário (lançado pelo serviço via CreateProcessAsUser),
// nunca no serviço (Session 0). Lê o mesmo config.json do serviço.
func runCompanion() error {
	// argv do PRÓPRIO processo decide o modo -- nunca a pipe (ver
	// companion_system_windows.go). Log separado: o companion de usuário e o
	// SYSTEM podem rodar ao mesmo tempo (usuário loga com sessão aberta).
	companionSystemMode = isSystemSessionMode(os.Args)
	if companionSystemMode {
		initLogger("companion-system.log")
	} else {
		initLogger("companion.log")
	}

	// Instância única garantida por companionPipeLoop (não por um probe
	// separado aqui): se já existir outra instância servindo a pipe,
	// winio.ListenPipe falha (FILE_CREATE na 1ª instância) e
	// companionPipeLoop encerra o processo. Um probe prévio seria só
	// check-then-act redundante — winio.ListenPipe JÁ É a checagem atômica
	// de instância única que importa.
	cfg, err := loadConfigReadOnly()
	if err != nil {
		logWarn(fmt.Sprintf("companion: erro ao carregar config: %v — usando padrão.", err))
	}
	// 1x por processo, logo após o load — ver comentário de featureLiveAccessFlag
	// em commands.go. Companion e serviço leem o MESMO config.json do disco,
	// então sempre concordam sem nenhuma propagação manual entre eles.
	setFeatureLiveAccessEnabled(cfg.FeatureLiveAccess)
	if cfg.ServerURL == "" || cfg.Token == "" {
		// Processo roda sem console (CreateProcessAsUser + CREATE_NO_WINDOW,
		// task futura) — log.Fatalf em main.go escreveria só no stderr, que
		// se perde sem console. Loga aqui, onde já temos companion.log
		// garantido pelo initLogger acima, antes de devolver o erro.
		err := fmt.Errorf("companion: ServerURL/Token ausentes — serviço ainda não registrou")
		logError(err.Error())
		return err
	}

	if companionSystemMode {
		logInfo("Companion iniciado (modo SYSTEM, sessão do console).")
	} else {
		logInfo("Companion iniciado.")
	}

	// Trava já de cara, antes de qualquer sessão poder pedir lock-local-input
	// ("Travar usuário") — ver comentário de startBlockInputWorker em
	// input_windows.go pro bug real que isto corrige (BlockInput(false)
	// falhando sempre que chamado de uma OS thread diferente da que chamou
	// BlockInput(true)).
	startBlockInputWorker()

	// stopCh ainda não é observado por este select — nenhuma task implementou
	// shutdown gracioso via pipe ainda. Até lá, o processo encerra de 3
	// formas: (1) morto externamente pelo serviço via terminateCompanion
	// (agent.go/updater.go — TerminateProcess de verdade, não só
	// CloseHandle), (2) morto pelo Job Object (kill-on-close) se o serviço
	// morrer sem passar por (1), ou (3) sozinho, via os.Exit em
	// companionPipeLoop, se não conseguir abrir a pipe OU se o Accept()
	// dela falhar por um motivo real (não o fechamento intencional via
	// stopCh — ver listenPipe, pipe_windows.go). Quando start/stop-live-session (companionPipeLoop)
	// ganhar um sinal de "encerrar" normal, trocar este select{} por
	// `select { case <-stopCh: return nil }` pra sair de fato.
	stopCh := make(chan struct{})
	// FEATURE_LIVE_ACCESS: mesma flag do server (ver server/app.js) — feature
	// ainda incompleta (Task 3/13 do agente), nunca reportar atividade pro
	// servidor antes dele ter a rota /api/activity habilitada, senão as 224
	// máquinas martelam 404 a cada 4s indefinidamente.
	// Companion SYSTEM: sem usuário, sem relatório de atividade; e sai sozinho
	// quando fica sem sessão ao vivo (não deixa processo SYSTEM sobrando).
	if companionSystemMode {
		go systemCompanionIdleWatch(stopCh, func() { os.Exit(0) }, systemCompanionIdleTick, systemCompanionIdleExit)
	} else if featureLiveAccessEnabled() {
		go activityReportLoop(cfg, stopCh)
	}
	go companionPipeLoop(cfg, stopCh)

	select {} // bloqueia forever — processo companion vive até ser morto pelo serviço
}

// ActivityPayload é o corpo JSON de POST /api/activity.
type ActivityPayload struct {
	WindowTitle string `json:"windowTitle"`
	ProcessName string `json:"processName"`
}

func buildActivityPayload(windowTitle, processName string) ActivityPayload {
	return ActivityPayload{WindowTitle: windowTitle, ProcessName: processName}
}

const activityReportIntervalSecs = 4

// activityReportLoop reporta a janela em foco pro servidor a cada ~4s
// (ver spec: "3-5s"). Erros de captura ou de rede não derrubam o loop —
// só pula o ciclo e tenta de novo no próximo tick.
func activityReportLoop(cfg *Config, stopCh <-chan struct{}) {
	ticker := time.NewTicker(activityReportIntervalSecs * time.Second)
	defer ticker.Stop()
	// Timeout menor que o intervalo do ticker: se uma request atrasasse mais
	// que activityReportIntervalSecs, a cadência real divergiria em silêncio
	// do "~4s" documentado acima (o time.Ticker descarta ticks em atraso em
	// vez de empilhar, então não há corrida — só relatório atrasado sem log).
	client := &http.Client{Timeout: 3 * time.Second}
	consecutiveFailures := 0

	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			title, proc, err := captureForegroundWindow()
			if err != nil {
				continue // sem janela em foco (ex: tela de login) — tenta de novo no próximo tick
			}
			payload := buildActivityPayload(title, friendlyProcessName(proc))
			if err := sendActivityPayload(client, cfg, payload); err != nil {
				consecutiveFailures++
				// Loga só a 1ª falha — se o servidor cair, evita ~21.600
				// linhas/dia (e outras tantas no Windows Event Log, que não
				// tem a mesma rotação de companion.log) repetindo o mesmo erro.
				if consecutiveFailures == 1 {
					logWarn(fmt.Sprintf("companion: erro ao reportar atividade: %v", err))
				}
				continue
			}
			if consecutiveFailures > 0 {
				logInfo(fmt.Sprintf("companion: report de atividade recuperado após %d falha(s) consecutiva(s)", consecutiveFailures))
				consecutiveFailures = 0
			}
		}
	}
}

func sendActivityPayload(client *http.Client, cfg *Config, payload ActivityPayload) error {
	data, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequest("POST", cfg.ServerURL+"/api/activity", bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+cfg.Token)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	// Drena o body antes de fechar — sem isso o http.Transport não devolve a
	// conexão pro pool keep-alive, forçando handshake TCP/TLS novo a cada
	// tick (relevante a 1 req/4s por máquina em 224 máquinas).
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("servidor retornou status %d", resp.StatusCode)
	}
	return nil
}

// companionPipeLoop roda no companion: abre a pipe local e despacha cada
// mensagem recebida do serviço pra handleCompanionPipeMessage. Fecha cfg
// sobre o handler (closure) porque listenPipe exige func(pipeMessage)
// pipeMessage — cfg não cabe na assinatura do protocolo da pipe.
func companionPipeLoop(cfg *Config, stopCh <-chan struct{}) {
	err := listenPipe(func(msg pipeMessage) pipeMessage {
		return handleCompanionPipeMessage(msg, cfg)
	}, stopCh)
	if err != nil {
		// Fatal: sem pipe aberta este companion não atende nenhum comando
		// (nenhum capture-screenshot/start-live-session chega) e pode estar
		// competindo por uma pipe que um órfão da sessão anterior ainda
		// detém (ver garantia de instância única em runCompanion). Sai e
		// deixa sessionWatchLoop (serviço) relançar com backoff, em vez de
		// ficar vivo pra sempre em select{} sem funcionar.
		logError(fmt.Sprintf("companion: listenPipe falhou, encerrando processo: %v", err))
		os.Exit(1)
	}
}

// handleCompanionPipeMessage despacha mensagens recebidas do serviço via
// pipe. Testável isoladamente (não depende do listener de pipe em si).
//
// cfg é o config do COMPANION, carregado localmente por runCompanion via
// loadConfigReadOnly — nunca msg.ServerURL. A pipe aceita conexões
// concorrentes de qualquer processo rodando sob o mesmo SID do usuário
// (ver pipeSecurityDescriptor), não só do serviço; confiar em ServerURL
// vindo da mensagem deixaria um processo local não relacionado instruir o
// companion a transmitir a tela do usuário (10fps, mode Normal/Shadow) pra
// um servidor arbitrário — exfiltração completa, não só ruído/DoS local.
// cfg.ServerURL garante que o companion só conecta no servidor real,
// mesmo que o resto da mensagem tenha vindo de um processo não confiável.
func handleCompanionPipeMessage(msg pipeMessage, cfg *Config) pipeMessage {
	// Companion SYSTEM só atende a sessão ao vivo: screenshot avulso (e
	// qualquer coisa futura, como arquivo/clipboard) nunca roda como SYSTEM.
	if !systemModeAllows(msg.Type) {
		return pipeMessage{RequestID: msg.RequestID, Error: fmt.Sprintf("companion SYSTEM não atende %q", msg.Type)}
	}
	switch msg.Type {
	case "capture-screenshot":
		jpegBytes, err := captureOneScreenshotJPEG(defaultJPEGQuality)
		if err != nil {
			return pipeMessage{RequestID: msg.RequestID, Error: err.Error()}
		}
		return pipeMessage{
			RequestID:        msg.RequestID,
			ResultJPEGBase64: base64.StdEncoding.EncodeToString(jpegBytes),
		}
	case "start-live-session":
		return companionStartLiveSession(msg, cfg)
	case "stop-live-session":
		if msg.SessionID == "" {
			return pipeMessage{RequestID: msg.RequestID, Error: "stop-live-session: sessionId obrigatório e ausente"}
		}
		logInfo(fmt.Sprintf("companion: stop-live-session recebido (sessão %s)", msg.SessionID))
		stopLiveSessionFn(msg.SessionID)
		return pipeMessage{RequestID: msg.RequestID}
	default:
		if resp, ok := companionQueryPipeMessage(msg); ok {
			return resp
		}
		return pipeMessage{RequestID: msg.RequestID, Error: fmt.Sprintf("tipo de mensagem desconhecido: %s", msg.Type)}
	}
}

// companionQueryPipeMessage responde as mensagens de SÓ-CONSULTA (não mudam
// estado) -- extraído de handleCompanionPipeMessage pro limite de complexidade
// ciclomática (cyclop, max 10). ok=false: tipo não é de consulta.
func companionQueryPipeMessage(msg pipeMessage) (pipeMessage, bool) {
	switch msg.Type {
	case "live-session-active":
		return pipeMessage{RequestID: msg.RequestID, Active: liveSessionStatusFn(msg.SessionID)}, true
	case "foreground-elevated":
		// Só o companion do usuário responde (vive na sessão interativa): ele
		// devolve só o PID da janela em foco -- média integridade não lê o
		// token de um processo elevado. O serviço (SYSTEM) lê a integridade
		// desse PID pra decidir o roteamento adminControl (livehandoff_windows
		// .go / foreground_integrity_windows.go).
		return pipeMessage{RequestID: msg.RequestID, ForegroundPID: foregroundWindowPIDFn()}, true
	}
	return pipeMessage{}, false
}

// companionStartLiveSession trata start-live-session na pipe (extraído de
// handleCompanionPipeMessage pro limite de complexidade).
func companionStartLiveSession(msg pipeMessage, cfg *Config) pipeMessage {
	if msg.SessionID == "" {
		// A pipe é uma fronteira de confiança própria — o ACL (ver
		// pipeSecurityDescriptor) permite qualquer processo do mesmo
		// usuário conectar, não só o serviço. Não confiar ciegamente no
		// que chega, mesmo padrão já validado em commands.go pro lado
		// do serviço (handleStartLiveSession/handleStopLiveSession).
		return pipeMessage{RequestID: msg.RequestID, Error: "start-live-session: sessionId obrigatório e ausente"}
	}
	logInfo(fmt.Sprintf("companion: start-live-session recebido (sessão %s, mode %s, requireWinlogon %v, adminControl %v)", msg.SessionID, msg.Mode, msg.RequireWinlogon, msg.AdminControl))
	if msg.RequireWinlogon {
		if err := requireWinlogonDesktopFn(); err != nil {
			return pipeMessage{RequestID: msg.RequestID, Error: err.Error()}
		}
	}
	// startLiveSessionFn devolve o resultado real (não um pre-check
	// separado via isLiveSessionActive) — um pre-check teria uma janela
	// de check-then-act real entre ele e esta chamada (pipe aceita
	// conexões concorrentes), fazendo o ACK mentir sobre duplicata.
	// cfg.ServerURL (local), nunca msg.ServerURL — ver comentário da
	// função sobre por quê.
	// companionSystemMode: o companion SYSTEM é o novo modo session-zero
	// (tela de login) -- reanexa à desktop de input a cada frame.
	if !startLiveSessionFn(msg.SessionID, msg.Mode, msg.CompanionToken, cfg.ServerURL, companionSystemMode) {
		return pipeMessage{RequestID: msg.RequestID, Error: fmt.Sprintf("sessão %s %s", msg.SessionID, liveSessionAlreadyActiveMsg)}
	}
	if msg.AdminControl {
		// Controle de janela elevada: input SYSTEM liberado na desktop
		// Default/Winlogon (systemAdminInputAllowed). Sem winlogonGuard --
		// segurar a área de trabalho AQUI é o objetivo, não a anomalia que o
		// guard existe pra encerrar.
		markLiveSessionAdminControlFn(msg.SessionID)
	}
	if msg.RequireWinlogon {
		// Logo depois do start: o WS ainda está discando, nenhum input
		// chegou. Daqui pra frente input só passa com a Winlogon ativa e a
		// sessão acaba se a área de trabalho ficar na tela sem o companion
		// do usuário assumir (guardWinlogonOnlySession).
		markLiveSessionWinlogonOnlyFn(msg.SessionID)
		safeGo("winlogonGuard-"+msg.SessionID, func() { guardWinlogonOnlySession(msg.SessionID, winlogonGuardInterval, winlogonGuardGrace) })
	}
	return pipeMessage{RequestID: msg.RequestID}
}

// requireWinlogonDesktopFn: indireção testável de requireWinlogonDesktop.
var requireWinlogonDesktopFn = requireWinlogonDesktop

// sessionShuttingDownFn: GetSystemMetrics(SM_SHUTTINGDOWN) da sessão deste
// processo (o companion SYSTEM roda na sessão do console).
var sessionShuttingDownFn = sessionShuttingDown

// liveSessionAlreadyActiveMsg: fim do erro de start duplicado. O roteador
// (livehandoff_windows.go) trata como sucesso: o destino já tem a sessão.
const liveSessionAlreadyActiveMsg = "já está ativa"

// ownSessionLockedFn: a sessão do Windows deste processo está bloqueada?
var ownSessionLockedFn = ownSessionLocked

// ownSessionHasUserFn: há usuário logado na sessão do Windows deste processo?
// Erro conta como "há" (o mais restritivo).
var ownSessionHasUserFn = ownSessionHasUser

func ownSessionID() (uint32, bool) {
	var sid uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &sid); err != nil {
		return 0, false
	}
	return sid, true
}

func ownSessionLocked() bool {
	sid, ok := ownSessionID()
	if !ok {
		return false
	}
	locked, known := sessionLockStateFn(sid)
	return known && locked
}

func ownSessionHasUser() bool {
	sid, ok := ownSessionID()
	if !ok {
		return true
	}
	logged, err := consoleHasLoggedUserFn(sid)
	return err != nil || logged
}

// requireWinlogonDesktop recusa a troca de sessão (RequireWinlogon) fora da
// tela de bloqueio, da tela de login e da saída/desligamento -- ver
// systemInputAllowed.
func requireWinlogonDesktop() error {
	if err := systemInputAllowed(); err != nil {
		return fmt.Errorf("troca de sessão recusada: %w", err)
	}
	return nil
}

// systemInputAllowed: o companion SYSTEM só pode mostrar/injetar input quando
// a desktop Winlogon está na tela E a sessão do Windows está bloqueada,
// saindo/desligando (SM_SHUTTINGDOWN) ou sem ninguém logado (tela de login).
// A desktop Winlogon sozinha não basta: ela também aparece no UAC (secure
// desktop) e no Ctrl+Alt+Del com a máquina desbloqueada -- fora do escopo
// (decisão do André, 21/12/2026).
func systemInputAllowed() error {
	if err := ensureWinlogonDesktopActive(); err != nil {
		return err
	}
	if ownSessionLockedFn() || sessionShuttingDownFn() || !ownSessionHasUserFn() {
		return nil
	}
	return errors.New("sessão do Windows desbloqueada com usuário logado")
}

// systemInputCacheTTL: mouse gera dezenas de eventos por segundo; as
// consultas Win32 de systemInputAllowed são reaproveitadas por este tempo.
const systemInputCacheTTL = 250 * time.Millisecond

var systemInputCache struct {
	mu  sync.Mutex
	at  time.Time
	err error
}

// systemInputAllowedCachedFn: indireção testável de systemInputAllowedCached.
var systemInputAllowedCachedFn = systemInputAllowedCached

func systemInputAllowedCached() error {
	systemInputCache.mu.Lock()
	defer systemInputCache.mu.Unlock()
	if now := time.Now(); now.Sub(systemInputCache.at) >= systemInputCacheTTL {
		systemInputCache.err, systemInputCache.at = systemInputAllowed(), now
	}
	return systemInputCache.err
}

// systemAdminInputAllowed: gate da sessão adminControl (janela elevada na área
// de trabalho do usuário logado). Diferente de systemInputAllowed (tela de
// login/bloqueio), aqui o input SYSTEM é liberado na desktop do console
// ENQUANTO ELA É A "Default" -- janela elevada normal (Gerenciador de Tarefas,
// diálogo de desinstalação, app como administrador). O secure desktop
// (Winlogon: UAC, Ctrl+Alt+Del) fica de FORA de propósito (decisão do André,
// 21/12/2026, mantida): adminControl não dá input na tela de UAC/Ctrl+Alt+Del.
// Só é alcançado pelo caminho de input, que já é Normal-only
// (handleLiveSessionInput). Guarda: desktop ativa legível e == "Default", E
// usuário logado no console (adminControl é pras janelas DELE).
func systemAdminInputAllowed() error {
	name, err := activeDesktopNameFn()
	if err != nil {
		return fmt.Errorf("desktop ativa não lida: %w", err)
	}
	if !strings.EqualFold(name, "Default") {
		return fmt.Errorf("desktop ativa é %q, não Default (secure desktop fora do adminControl)", name)
	}
	if !ownSessionHasUserFn() {
		return errors.New("sem usuário logado no console (adminControl exige usuário logado)")
	}
	return nil
}

var systemAdminInputCache struct {
	mu  sync.Mutex
	at  time.Time
	err error
}

// systemAdminInputAllowedCachedFn: indireção testável de systemAdminInputAllowedCached.
var systemAdminInputAllowedCachedFn = systemAdminInputAllowedCached

// systemAdminInputAllowedCached: mesma estratégia de systemInputAllowedCached
// (mouse gera dezenas de eventos por segundo), cache separado.
func systemAdminInputAllowedCached() error {
	systemAdminInputCache.mu.Lock()
	defer systemAdminInputCache.mu.Unlock()
	if now := time.Now(); now.Sub(systemAdminInputCache.at) >= systemInputCacheTTL {
		systemAdminInputCache.err, systemAdminInputCache.at = systemAdminInputAllowed(), now
	}
	return systemAdminInputCache.err
}

// ensureWinlogonDesktopActive: nil só se a desktop de input ativa é a
// Winlogon (leitura com erro conta como não).
func ensureWinlogonDesktopActive() error {
	name, err := activeDesktopNameFn()
	if err != nil {
		return fmt.Errorf("desktop ativa não lida: %w", err)
	}
	if !strings.EqualFold(name, "Winlogon") {
		return fmt.Errorf("desktop ativa é %q, não Winlogon", name)
	}
	return nil
}

// winlogonGuardInterval: cadência da vigia de sessões trocadas.
const winlogonGuardInterval = 500 * time.Millisecond

// winlogonGuardGrace: quanto tempo a área de trabalho pode ficar na tela
// numa sessão trocada antes de a vigia encerrá-la. No desbloqueio o serviço
// devolve a sessão pro companion do usuário em ~1s; depois de um logoff, o
// companion do usuário novo leva até 15s (sessionWatch) pra nascer.
const winlogonGuardGrace = 20 * time.Second

// guardWinlogonOnlySession encerra (sem reconexão) a sessão trocada se ela
// ficar mais de grace fora de systemInputAllowed (área de trabalho, ou UAC/
// Ctrl+Alt+Del com a máquina desbloqueada) sem o companion do usuário assumir (o relay fecha esta conexão com 4003 quando ele assume, e
// a sessão sai do mapa). Sai sozinha quando a sessão acaba. O input fora da
// Winlogon é barrado na hora (withActiveDesktopIfSessionZero).
func guardWinlogonOnlySession(sessionID string, interval, grace time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	var offSince time.Time
	for now := range ticker.C {
		if !isLiveSessionActiveFn(sessionID) {
			return
		}
		err := systemInputAllowed()
		if err == nil {
			offSince = time.Time{}
			continue
		}
		if offSince.IsZero() {
			offSince = now
		}
		if now.Sub(offSince) >= grace {
			logInfo(fmt.Sprintf("companion: sessão %s trocada encerrada (%v por %s sem o companion do usuário assumir)", sessionID, err, grace))
			stopLiveSessionFn(sessionID)
			return
		}
	}
}

// startLiveSessionFn e stopLiveSessionFn apontam pra implementação real em
// livesession_windows.go (conexão WebSocket /live + loop de frames). Vars
// (não funções fixas) pra serem mockáveis em teste, mesmo padrão já usado
// neste pacote (captureScreenJPEGFn) e em commands.go/pipe_windows.go
// (requestScreenshotFromCompanionFn/sendPipeRequestFn).
//
// Var global mutável, mesmo cuidado das outras: nenhum teste deste pacote
// usa t.Parallel() hoje; não adicionar enquanto mocks destas vars existirem,
// ou corrompe outros testes silenciosamente.
var startLiveSessionFn = startLiveSession // bool: false = duplicado, ignorado
var stopLiveSessionFn = stopLiveSession
