package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/windows"
)

// Agent e o core do agente: gerencia heartbeat e polling de comandos.
type Agent struct {
	cfg         *Config
	client      *http.Client // cliente geral (5 min) — comandos longos, NF-Ce
	hbClient    *http.Client // cliente exclusivo do heartbeat (10 s) — falha rápido sob pressão de memória
	stopCh      chan struct{}
	wolEnabled  *bool  // cached após primeira verificação
	motherboard string // cached após primeira verificação
	osVersion   string // cached na inicialização

	// reboot pedido por handleReboot, disparado no fim do lote de comandos
	// (runPendingReboot). "" = nenhum pendente.
	rebootMu        sync.Mutex
	pendingRebootID string

	// offline event detection
	mu            sync.Mutex
	lastSuccessAt time.Time // zero = nunca teve sucesso

	// update deduplication — previne goroutines concorrentes de update
	updating bool
	// updBackoff: espera exponencial global entre tentativas de update que
	// falharam, persistida em disco — usar via a.backoff(), ver updater.go
	// (incidente 06-14/12/2026).
	updBackoff updateBackoff
	// executablePathFn: substituível em teste; nil usa os.Executable. Sem isso
	// o teste de checkAndUpdate gravaria .new/.old ao lado do binário de teste.
	executablePathFn func() (string, error)

	// drSetupInProgress: guard de reentrância pro comando dr-setup — ver
	// handleDRSetup (commands.go) pro porquê (installVeeam sem timeout +
	// runCommandWithDeadline abandonando o comando sem matar o processo real).
	drSetupInProgress atomic.Bool

	// acesso remoto (FEATURE_LIVE_ACCESS) — estado do companion lançado por
	// sessionWatchLoop na sessão ativa. companionPID/Handle/Job são
	// lidos/escritos por 3 goroutines diferentes (sessionWatchTick, stop()
	// — goroutine do SCM — e checkAndUpdate — goroutine do updater, ambas
	// via terminateCompanion), não só sessionWatchTick — atomic é o que
	// garante que só UM desses chamadores feche cada handle (Swap), não
	// um mutex dedicado. consecutiveLaunchFailures/nextLaunchAttemptAt/
	// companionLaunchedAt continuam só-sessionWatchTick de verdade (campos
	// de decisão do backoff, nunca lidos fora dali).
	companionPID              atomic.Uint32
	companionSession          atomic.Uint32
	companionHandle           atomic.Uintptr // windows.Handle do processo companion vivo (0 = nenhum)
	// companionGen: sobe a cada companion de usuário lançado -- o roteador de
	// sessões ao vivo (livehandoff_windows.go) sabe que um companion novo não
	// tem as sessões do anterior.
	companionGen atomic.Uint64
	consecutiveLaunchFailures int
	nextLaunchAttemptAt       time.Time // zero = sem backoff pendente
	companionLaunchedAt       time.Time // zero = nenhum companion lançado ainda; ver companionMinHealthyUptime
	// reconnectFailureCount: só-sessionWatchTick, conta falhas consecutivas
	// de reconnectSessionToConsoleFn pra throttle de log (ver
	// tryReconnectDisconnectedSession) — achado 🟡 do code-reviewer:
	// sem isso, tscon falhando sempre (ex: ERROR_ACCESS_DENIED) logaria
	// WARN a cada 15s pra sempre, nas 130 máquinas.
	reconnectFailureCount int
	// companionJob: um Job Object NOVO por geração de companion (não 1 job
	// reusado pra vida inteira do serviço — ver doc de createCompanionJobObject
	// em session_windows.go pro porquê: reusar entre sessões diferentes
	// arriscaria AssignProcessToJobObject falhar por mismatch de sessão).
	companionJob atomic.Uintptr

	// terminateCompanionFn: substituível em teste (TestSessionWatchTick) —
	// nil usa o método real terminateCompanion. Mesmo padrão de
	// enumerateSessionsFn/isCompanionAliveFn/launchCompanionFn abaixo, só
	// que como campo porque terminateCompanion precisa dos atomics acima
	// (não é função livre).
	terminateCompanionFn func()

	// systemCompanion: companion SYSTEM da tela de login (sem usuário logado),
	// separado do companion de usuário acima -- sessionWatchTick nunca mexe
	// nele. Ver companion_system_windows.go.
	systemCompanion systemCompanionState
	// liveHandoff: sessões ao vivo abertas no companion do usuário, pra
	// passar pro companion SYSTEM se ele morrer no logoff/reinício (ver
	// livehandoff_windows.go).
	liveHandoff liveHandoffState
}

// enumerateSessionsFn/isCompanionAliveFn/launchCompanionFn: substituíveis em
// teste, mesmo padrão já usado neste pacote (captureScreenJPEGFn em
// companion.go, requestScreenshotFromCompanionFn em commands.go) — sem isso,
// sessionWatchTick só é testável chamando enumerateSessions/isCompanionAlive/
// launchCompanion de verdade (syscalls Win32, não disponíveis em CI).
var (
	enumerateSessionsFn         = enumerateSessions
	isCompanionAliveFn          = isCompanionAlive
	launchCompanionFn           = launchCompanion
	reconnectSessionToConsoleFn = reconnectSessionToConsole
)

// HeartbeatPayload e o JSON enviado ao servidor a cada ciclo.
type HeartbeatPayload struct {
	MachineID   string       `json:"machineId"`
	Token       string       `json:"token"`
	Hostname    string       `json:"hostname"`
	Version     string       `json:"agentVersion"`
	Metrics     *Metrics     `json:"metrics"`
	WolEnabled  *bool        `json:"wolEnabled,omitempty"`
	Motherboard string       `json:"motherboard,omitempty"`
	OsVersion   string       `json:"osVersion,omitempty"`
	DrStatus    *DRStatus    `json:"dr_status,omitempty"`
	IPBan       *IPBanStatus `json:"ipban,omitempty"`
}

// HeartbeatResponse e a resposta do servidor ao heartbeat.
type HeartbeatResponse struct {
	OK            bool       `json:"ok"`
	LatestVersion string     `json:"latestVersion"`
	UpdateInfo    UpdateInfo `json:"updateInfo"`
}

// RegisterResponse e a resposta do endpoint POST /api/register.
type RegisterResponse struct {
	Token     string `json:"token"`
	MachineID string `json:"machineId"`
}

// CommandAck e o payload de confirmacao de execucao de um comando.
type CommandAck struct {
	CommandID string `json:"commandId"`
	MachineID string `json:"machineId"`
	Token     string `json:"token"`
	Success   bool   `json:"success"`
	Message   string `json:"message"`
}

// safeGo executa fn em goroutine com recover — panic não encerra o processo.
func safeGo(name string, fn func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				logError(fmt.Sprintf("PANIC goroutine %s: %v", name, r))
			}
		}()
		fn()
	}()
}

func newAgent() *Agent {
	// Antes do load: os avisos de config (leitura falhou, chaves do Acesso
	// Remoto não gravadas) precisam chegar no agent.log.
	initLogger("agent.log")

	cfg, err := loadServiceConfig()
	if err != nil {
		// loadConfig já retorna defaultConfig() com UUID estável — NÃO gerar novo UUID.
		logWarn(fmt.Sprintf("Erro ao carregar config: %v — usando padrao.", err))
	}
	// 1x por processo, logo após o load — ver comentário de featureLiveAccessFlag
	// em commands.go.
	setFeatureLiveAccessEnabled(cfg.FeatureLiveAccess)
	setFeatureSessionZeroCaptureEnabled(cfg.FeatureSessionZeroCapture)

	// http.DefaultClient (usado por http.Get em dr.go/updater.go/lhm.go,
	// nenhum deles com transport próprio) ganha o mesmo fallback de DNS.
	// baseTransport é o http.DefaultTransport ORIGINAL, clonado (nunca
	// literal &http.Transport{} vazio) — achado 🔴 do code-reviewer: criar
	// um Transport do zero perde Proxy (ProxyFromEnvironment — HTTP_PROXY/
	// HTTPS_PROXY), TLSHandshakeTimeout e MaxIdleConns default, quebrando
	// silenciosamente qualquer loja que dependa de proxy de saída.
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		baseTransport = &http.Transport{}
	}
	newResilientTransport := func() *http.Transport {
		t := baseTransport.Clone()
		t.DialContext = resilientDialContext
		return t
	}
	http.DefaultTransport = newResilientTransport()

	return &Agent{
		cfg:    cfg,
		stopCh: make(chan struct{}),
		client: &http.Client{
			Timeout:   5 * time.Minute,
			Transport: newResilientTransport(),
		},
		hbClient: &http.Client{
			Transport: newResilientTransport(),
			Timeout:   10 * time.Second,
		},
	}
}

func (a *Agent) start() error {
	if a.cfg.ServerURL == "" {
		return fmt.Errorf("ServerURL nao configurado. Execute: agent.exe -server URL")
	}

	cleanOldExe() // remove .old de atualizacao anterior

	// Registra no servidor se nao tiver token
	if a.cfg.Token == "" {
		if err := a.register(); err != nil {
			logWarn(fmt.Sprintf("Registro falhou: %v. Tentando sem token.", err))
		}
	}

	// Loop de heartbeat
	go a.heartbeatLoop()

	// Loop de polling de comandos
	go a.commandLoop()

	// Loop de snapshot horário (24x/dia)
	go a.hourlySnapshotLoop()

	// Monitoramento de serviços NCR Voyix (apenas máquinas BOH)
	go a.serviceMonitorLoop()

	// FEATURE_LIVE_ACCESS: mesma flag usada em companion.go — feature ainda
	// incompleta (Task 5/13 do agente), não lançar o companion em produção
	// antes do servidor e do restante da feature estarem prontos.
	if featureLiveAccessEnabled() {
		go a.sessionWatchLoop()
		if featureSessionZeroCaptureEnabled() {
			safeGo("liveHandoff", a.liveHandoffLoop)
		}
	}

	safeGo("lhm", func() { ensureLHM(a.cfg.ServerURL) })
	safeGo("winEvents", a.winEventsLoop)
	safeGo("wolStatus", a.collectWolStatus)

	return nil
}

func (a *Agent) collectWolStatus() {
	enabled := checkAndEnableWolDriver()
	a.wolEnabled = &enabled
	a.motherboard = getMotherboardInfo()
	a.osVersion = getWindowsVersion()
	logInfo(fmt.Sprintf("WoL driver: %v | Placa: %s | SO: %s", enabled, a.motherboard, a.osVersion))
}

// winEventsLoop coleta o Windows Event Log logo no start do agente (pega os
// eventos de boot/queda desde o último ciclo antes de desligar) e depois a
// cada winEventsInterval. Antes de 14/12/2026 só rodava uma vez no boot.
//
// O cursor fica só nesta goroutine (lido 1x do config no start) e é
// persistido em config.json via saveConfigPreservingDiskEdits, que regrava
// só este campo por cima do disco — não briga com o heartbeat.
func (a *Agent) winEventsLoop() {
	// Espera o token (até 60s) — sem ele o servidor recusa o POST.
	for i := 0; i < 20 && a.cfg.Token == ""; i++ {
		time.Sleep(3 * time.Second)
	}

	// Espalha a frota: release-auto.ps1 reinicia ~130 agentes em ~40s, e
	// sem isto todos mandariam POST /api/win-events no mesmo minuto, toda
	// hora (o 1º ciclo, com 24h de janela, é o lote mais pesado). O ticker
	// herda o deslocamento, então os ciclos seguintes também ficam espalhados.
	select {
	case <-time.After(winEventsStartJitter()):
	case <-a.stopCh:
		return
	}

	cursor := parseCursor(a.cfg.LastEventsCollectedAt)
	cursor = a.winEventsTick(cursor)
	ticker := time.NewTicker(winEventsInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			cursor = a.winEventsTick(cursor)
		case <-a.stopCh:
			return
		}
	}
}

// winEventsTick roda um ciclo e devolve o cursor (novo, ou o mesmo se
// falhou). Panic não derruba o loop.
func (a *Agent) winEventsTick(cursor time.Time) (next time.Time) {
	next = cursor
	defer func() {
		if r := recover(); r != nil {
			logError(fmt.Sprintf("winEvents panic: %v — tenta de novo no próximo ciclo", r))
		}
	}()
	if a.cfg.Token == "" {
		logWarn("winEvents: sem token ainda, pulando ciclo")
		return cursor
	}
	n, err := runWinEventsCycle(cursor, time.Now(), collectWindowsEvents, a.sendEvents)
	if err != nil {
		logWarn(fmt.Sprintf("winEvents: %v — cursor mantido em %s", err, cursor.Format(time.RFC3339)))
		return cursor
	}
	if n.Equal(cursor) {
		return cursor
	}
	nStr := n.UTC().Format(time.RFC3339Nano)
	if err := saveConfigPreservingDiskEdits(a.cfg, func(fresh *Config) { fresh.LastEventsCollectedAt = nStr }); err != nil {
		logWarn(fmt.Sprintf("winEvents: falha ao salvar cursor (%v) — próximo restart pode reenviar eventos", err))
	}
	return n
}

// heartbeatJitterPct espalha heartbeat/polling de agentes que reiniciam
// juntos (ex: update fleet-wide via broadcast). Sem isso, um restart de toda
// a frota sincroniza todos os agentes no mesmo segundo contra o banco
// single-writer do servidor — causa raiz do incidente de 15/11/2026 (ver
// memoria do projeto: project_delirio_manager_incidente_sqlite_15_11).
const heartbeatJitterPct = 0.3

// maxInitialHeartbeatDelaySecs limita o delay inicial a um teto fixo,
// independente de IntervalSecs: uma config com intervalo bem maior que o
// default (30s) não deve esperar minutos pro primeiro heartbeat, o que
// atrasaria demais scripts de confirmação de rollout (ex: release-auto.ps1
// medindo quantas máquinas já reportaram a versão nova).
const maxInitialHeartbeatDelaySecs = 30

// jitteredDuration varia base em ±jitterPct, nunca retornando <= 0. jitterPct
// é uma fração (0.3 = ±30%).
func jitteredDuration(base time.Duration, jitterPct float64) time.Duration {
	if base <= 0 {
		return base
	}
	delta := float64(base) * jitterPct
	offset := (rand.Float64()*2 - 1) * delta // -delta..+delta
	d := base + time.Duration(offset)
	if d <= 0 {
		return base
	}
	return d
}

// safeSendHeartbeat roda sendHeartbeat protegido contra panic — chamado em
// todo start/restart do agent (incluindo restarts em massa via broadcast),
// então um panic aqui não pode matar o processo inteiro.
func (a *Agent) safeSendHeartbeat() {
	defer func() {
		if r := recover(); r != nil {
			logError(fmt.Sprintf("heartbeat panic: %v", r))
		}
	}()
	a.sendHeartbeat()
}

// initialHeartbeatDelay sorteia o delay inicial antes do primeiro heartbeat,
// em 0..min(intervalSecs, maxInitialHeartbeatDelaySecs). rand.Intn panica com
// n<=0: loadConfig normalmente sanitiza IntervalSecs (config.go, <10 → 30),
// mas o caminho de recuperação via .tmp em config corrompido pode devolver um
// valor fora dessa sanitização — por isso o guard aqui, mesmo padrão
// defensivo já usado em jitteredDuration.
func initialHeartbeatDelay(intervalSecs int) time.Duration {
	capSecs := min(intervalSecs, maxInitialHeartbeatDelaySecs)
	if capSecs <= 0 {
		capSecs = maxInitialHeartbeatDelaySecs
	}
	return time.Duration(rand.Intn(capSecs)) * time.Second
}

func (a *Agent) heartbeatLoop() {
	// Delay inicial aleatório antes do primeiro heartbeat, em vez de disparar
	// na hora: é o ponto onde um restart fleet-wide sincronizava todos os
	// agentes no mesmo segundo.
	initialDelay := initialHeartbeatDelay(a.cfg.IntervalSecs)
	select {
	case <-time.After(initialDelay):
	case <-a.stopCh:
		return
	}
	a.safeSendHeartbeat()

	for {
		wait := jitteredDuration(time.Duration(a.cfg.IntervalSecs)*time.Second, heartbeatJitterPct)
		select {
		case <-time.After(wait):
			a.safeSendHeartbeat()
		case <-a.stopCh:
			return
		}
	}
}

const sessionWatchIntervalSecs = 15
const maxLaunchBackoff = 5 * time.Minute

// sessionWatchLoop roda só no serviço (Session 0): detecta a sessão de
// usuário ativa e garante que o companion está rodando nela. Relança em
// logoff/logon (sessão muda) ou se o companion morreu por qualquer motivo.
func (a *Agent) sessionWatchLoop() {
	ticker := time.NewTicker(sessionWatchIntervalSecs * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.stopCh:
			return
		case <-ticker.C:
			// Panic num syscall Win32 aqui (ex: unsafe.Slice em enumerateSessions)
			// não pode matar o processo do serviço inteiro — mesmo padrão já
			// usado por heartbeatLoop/hourlySnapshotLoop/serviceMonitorLoop.
			func() {
				defer func() {
					if r := recover(); r != nil {
						logError(fmt.Sprintf("sessionWatch panic: %v", r))
					}
				}()
				a.sessionWatchTick()
			}()
		}
	}
}

// companionMinHealthyUptime: um companion que morre ANTES de ficar vivo por
// esse tempo é tratado como falha de lançamento pros fins do backoff (ver
// sessionWatchTick), mesmo que launchCompanion em si não tenha devolvido
// erro nenhum — ele só lança o processo, não garante que o companion
// consiga de fato funcionar (ex: listenPipe falhar e o companion chamar
// os.Exit). Sem isso, um companion que nasce e morre rápido repetidamente
// nunca incrementaria consecutiveLaunchFailures, e o watcher tentaria
// CreateProcessAsUser a cada 15s pra sempre (~5.760/dia/máquina).
const companionMinHealthyUptime = 30 * time.Second

func (a *Agent) sessionWatchTick() {
	sessions, err := enumerateSessionsFn()
	if err != nil {
		logWarn(fmt.Sprintf("sessionWatch: erro ao enumerar sessões: %v", err))
		return
	}
	activeID, ok := pickActiveSession(sessions)
	if !ok {
		a.tryReconnectDisconnectedSession(sessions)
		return // nada a lançar neste tick — resultado da reconexão só aparece no próximo
	}

	sessionChanged := activeID != a.companionSession.Load()
	alive := isCompanionAliveFn(windows.Handle(a.companionHandle.Load()))

	// Reseta o backoff aqui — não em recordCompanionLaunched (que roda
	// assim que o processo nasce, não depois dele provar que ficou de pé).
	// Resetar no nascimento fazia o backoff NUNCA escalar de verdade: um
	// companion que nasce e morre rápido repetidamente oscilava
	// 0 falhas→lança→(tick seguinte) morte detectada→1 falha→15s→lança
	// de novo→0 falhas→... pra sempre, preso em 15s, porque cada
	// lançamento bem-sucedido zerava o contador antes do próximo tick
	// poder registrar a morte rápida como falha real.
	a.resetBackoffIfCompanionHealthy(alive, sessionChanged)

	if !shouldRelaunchCompanion(alive, sessionChanged) {
		return
	}

	// Backoff: se o companion não para de falhar ao lançar (ex: exe
	// corrompido), não tentar de novo a cada 15s pra sempre — isso seria
	// churn de processo indefinido em 224 máquinas. Dobra o intervalo até
	// um teto de 5min a cada falha consecutiva; reseta (acima) só depois
	// do companion sobreviver companionMinHealthyUptime.
	if !a.nextLaunchAttemptAt.IsZero() && time.Now().Before(a.nextLaunchAttemptAt) {
		return
	}

	if a.companionDiedQuickly(alive, sessionChanged) {
		a.doTerminateCompanion() // limpa handle/job do companion que morreu rápido
		a.applyLaunchBackoff(fmt.Errorf("companion morreu %s após o lançamento (uptime mínimo esperado: %s)",
			time.Since(a.companionLaunchedAt).Round(time.Second), companionMinHealthyUptime))
		// Zera companionLaunchedAt: sem isso, se o tick seguinte ainda cair
		// dentro de companionMinHealthyUptime (ex: variação de tempo entre
		// ticks) e companionDiedQuickly rodar de novo antes de um novo
		// lançamento acontecer, a MESMA morte seria contada duas vezes como
		// falha — um degrau extra de backoff indevido.
		a.companionLaunchedAt = time.Time{}
		return
	}

	// terminateCompanion (não só CloseHandle): o companion antigo precisa
	// morrer de verdade antes do novo ser lançado, senão ele fica órfão
	// rodando na sessão desconectada E ainda detém a pipe (winio.ListenPipe
	// usa FILE_CREATE na 1ª instância — falha se a pipe já existir), fazendo
	// o companion novo nunca conseguir abrir a pipe.
	a.doTerminateCompanion()

	pid, handle, job, err := launchCompanionFn(activeID)
	if err != nil {
		a.applyLaunchBackoff(err)
		return
	}
	a.recordCompanionLaunched(activeID, pid, handle, job)
}

// hasLiveCompanion reporta se existe um companion rodando DE VERDADE agora
// (não só "foi lançado alguma vez") — mesma checagem que sessionWatchTick já
// usa pra decidir se relança. handleStartLiveSession/handleStopLiveSession
// (commands.go) usam isto pra escolher entre o caminho de sempre (pipe pro
// companion) e o modo session-zero (serviço assume direto, sem sessão
// interativa nenhuma — ver FEATURE_SESSION0_CAPTURE, config.go).
func (a *Agent) hasLiveCompanion() bool {
	return isCompanionAliveFn(windows.Handle(a.companionHandle.Load()))
}

// reconnectFailureLogThrottle: loga a 1ª falha de reconexão, depois só 1 a
// cada N tentativas (N*15s ≈ 5min) — tscon falhando persistentemente (ex:
// ERROR_ACCESS_DENIED) não pode inundar agent.log/Event Log pra sempre.
const reconnectFailureLogThrottle = 20

// tryReconnectDisconnectedSession tenta reconectar ao console uma sessão
// Disconnected (ex: economia de energia/tela desligada sem logoff) quando
// não há sessão Active — sem isso, sessionWatchTick nunca lançaria o
// companion nela até alguém tocar fisicamente a máquina (achado em produção
// 31/10/2026: DANIELA-ESC e Bruno presas assim por 11-13h). Sem backoff de
// TEMPO dedicado (tscon é local e barato, e o próprio pickActiveSession já
// não encontra nada pra relançar enquanto a sessão continuar Disconnected,
// então tentar de novo a cada tick de 15s só acelera a convergência) — só
// throttle de LOG pra falha persistente (ver reconnectFailureLogThrottle).
func (a *Agent) tryReconnectDisconnectedSession(sessions []sessionInfo) {
	sessionID, found := pickReconnectableSession(sessions)
	if !found {
		return
	}
	if err := reconnectSessionToConsoleFn(sessionID); err != nil {
		a.reconnectFailureCount++
		if a.reconnectFailureCount == 1 || a.reconnectFailureCount%reconnectFailureLogThrottle == 0 {
			logWarn(fmt.Sprintf("sessionWatch: sessão %d está Disconnected, tentativa de reconectar ao console falhou (%dª falha consecutiva): %v",
				sessionID, a.reconnectFailureCount, err))
		}
		return
	}
	a.reconnectFailureCount = 0
	logInfo(fmt.Sprintf("sessionWatch: sessão %d estava Disconnected, reconectada ao console — companion deve lançar no próximo tick", sessionID))
}

// resetBackoffIfCompanionHealthy zera consecutiveLaunchFailures/
// nextLaunchAttemptAt quando o companion atual está vivo, na sessão
// esperada, e já sobreviveu companionMinHealthyUptime desde que nasceu —
// ver sessionWatchTick pro porquê do reset não acontecer no nascimento.
// Extraído só pra manter sessionWatchTick dentro do limite de
// complexidade ciclomática do projeto (cyclop, max 10).
func (a *Agent) resetBackoffIfCompanionHealthy(alive, sessionChanged bool) {
	if !alive || sessionChanged || a.consecutiveLaunchFailures == 0 ||
		time.Since(a.companionLaunchedAt) < companionMinHealthyUptime {
		return
	}
	logInfo(fmt.Sprintf("sessionWatch: companion saudável há >= %s — resetando backoff (%d falha(s) consecutiva(s) zeradas)",
		companionMinHealthyUptime, a.consecutiveLaunchFailures))
	a.consecutiveLaunchFailures = 0
	a.nextLaunchAttemptAt = time.Time{}
}

// companionDiedQuickly reporta se o companion rastreado morreu antes de
// companionMinHealthyUptime desde o último lançamento — ver doc da
// constante pro porquê disso contar como falha de lançamento.
func (a *Agent) companionDiedQuickly(alive, sessionChanged bool) bool {
	return !alive && !sessionChanged && !a.companionLaunchedAt.IsZero() &&
		time.Since(a.companionLaunchedAt) < companionMinHealthyUptime
}

// recordCompanionLaunched grava o estado do companion recém-lançado. NÃO
// reseta consecutiveLaunchFailures/nextLaunchAttemptAt — o processo só
// acabou de nascer, não provou nada ainda; o reset (ver sessionWatchTick)
// só acontece depois dele sobreviver companionMinHealthyUptime.
func (a *Agent) recordCompanionLaunched(activeID, pid uint32, handle, job windows.Handle) {
	a.companionLaunchedAt = time.Now()
	a.companionPID.Store(pid)
	a.companionSession.Store(activeID)
	a.companionHandle.Store(uintptr(handle))
	a.companionJob.Store(uintptr(job))
	a.companionGen.Add(1)
	logInfo(fmt.Sprintf("Companion lançado (PID %d, sessão %d).", pid, activeID))
}

// applyLaunchBackoff registra uma falha de lançamento (ou de sobrevivência
// mínima, ver companionMinHealthyUptime) e agenda a próxima tentativa com
// backoff exponencial (15s, 30s, 60s... teto 5min).
func (a *Agent) applyLaunchBackoff(err error) {
	a.consecutiveLaunchFailures++
	// Expoente = tentativas já feitas ANTES desta (consecutiveLaunchFailures-1),
	// não o contador pós-incremento — senão a 1ª falha já pula pra 30s em
	// vez dos 15s documentados (off-by-one: 15·2^n pra n=0,1,2... falhas
	// anteriores, não pra n=1,2,3... que conta a falha atual também).
	backoff := time.Duration(1<<uint(min(a.consecutiveLaunchFailures-1, 5))) * sessionWatchIntervalSecs * time.Second
	if backoff > maxLaunchBackoff {
		backoff = maxLaunchBackoff
	}
	a.nextLaunchAttemptAt = time.Now().Add(backoff)
	logError(fmt.Sprintf("sessionWatch: falha ao lançar/manter companion (tentativa %d, próxima em %s): %v",
		a.consecutiveLaunchFailures, backoff, err))
}

func (a *Agent) commandLoop() {
	for {
		wait := jitteredDuration(time.Duration(a.cfg.PollSecs)*time.Second, heartbeatJitterPct)
		select {
		case <-time.After(wait):
			a.pollCommands()
		case <-a.stopCh:
			return
		}
	}
}

func (a *Agent) sendHeartbeat() {
	metrics, err := collectMetrics()
	if err != nil {
		logWarn(fmt.Sprintf("Erro ao coletar metricas: %v", err))
		metrics = &Metrics{}
	}

	hostname, _ := os.Hostname()
	payload := HeartbeatPayload{
		MachineID:   a.cfg.MachineID,
		Token:       a.cfg.Token,
		Hostname:    hostname,
		Version:     Version,
		Metrics:     metrics,
		WolEnabled:  a.wolEnabled,
		Motherboard: a.motherboard,
		OsVersion:   a.osVersion,
		IPBan:       collectIPBanStatus(),
	}

	if isVeeamInstalled() {
		s := getCachedDRStatus()
		payload.DrStatus = s
	}

	data, err := json.Marshal(payload)
	if err != nil {
		logWarn(fmt.Sprintf("Heartbeat marshal falhou: %v", err))
		return
	}
	req, err := http.NewRequest("POST", a.cfg.ServerURL+"/api/heartbeat", bytes.NewReader(data))
	if err != nil {
		logWarn(fmt.Sprintf("Heartbeat request falhou: %v", err))
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.cfg.Token)
	req.Header.Set("X-Agent-Version", Version)
	resp, err := a.hbClient.Do(req) // timeout 10s — falha rápido sob pressão de memória
	if err != nil {
		logWarn(fmt.Sprintf("Heartbeat falhou: %v", err))
		return
	}
	defer resp.Body.Close()

	switch resp.StatusCode {
	case http.StatusUnauthorized:
		logWarn("Token rejeitado. Re-registrando...")
		a.cfg.Token = ""
		_ = a.register()
	case http.StatusOK:
		a.onHeartbeatOK(resp.Body)
	}
}

func (a *Agent) onHeartbeatOK(body io.Reader) {
	now := time.Now().UTC()
	nowStr := now.Format(time.RFC3339)
	a.cfg.LastHeartbeatAt = nowStr
	_ = saveConfigPreservingDiskEdits(a.cfg, func(fresh *Config) { fresh.LastHeartbeatAt = nowStr })

	a.mu.Lock()
	prev := a.lastSuccessAt
	a.lastSuccessAt = now
	a.mu.Unlock()

	if !prev.IsZero() && now.Sub(prev) > 10*time.Minute {
		go a.reportOfflineEvent(prev, now)
	}

	var hbResp HeartbeatResponse
	if err := json.NewDecoder(body).Decode(&hbResp); err != nil {
		return
	}
	// Só versão ESTRITAMENTE maior: servidor anunciando versão igual, menor ou
	// lixo (ex.: o fallback "1.0.0" do incidente de 06-14/12/2026) não dispara nada.
	if isNewerVersion(hbResp.LatestVersion, Version) {
		a.maybeStartUpdate(UpdateInfo{Version: hbResp.LatestVersion, SHA256: hbResp.UpdateInfo.SHA256})
	}
}

// maybeStartUpdate dispara checkAndUpdate em goroutine; false = já havia um
// update em andamento (nada novo foi disparado).
func (a *Agent) maybeStartUpdate(info UpdateInfo) bool {
	a.mu.Lock()
	alreadyUpdating := a.updating
	if !alreadyUpdating {
		a.updating = true
	}
	a.mu.Unlock()
	if alreadyUpdating {
		return false
	}
	go func() {
		defer func() {
			a.mu.Lock()
			a.updating = false
			a.mu.Unlock()
		}()
		a.checkAndUpdate(info)
	}()
	return true
}

func (a *Agent) pollCommands() {
	url := fmt.Sprintf("%s/api/commands/%s", a.cfg.ServerURL, a.cfg.MachineID)
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+a.cfg.Token)
	req.Header.Set("X-Agent-Version", Version)

	resp, err := a.client.Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return
	}

	var cmdResp CommandResponse
	if err := json.Unmarshal(body, &cmdResp); err != nil {
		return
	}

	for _, cmd := range cmdResp.Commands {
		a.handleCommand(cmd)
	}
	a.runPendingReboot()
}

// commandExecutionDeadline limita quanto tempo UM comando pode travar
// commandLoop (goroutine única, ticker síncrono — ver commandLoop) antes de
// ser abandonado e o processamento seguir pro próximo comando/poll. Maior
// que qualquer timeout interno já existente (run_powershell: 30s; pipe do
// companion: pipeHandlerDeadline=10s) — nunca interfere neles. Cobre o
// caminho achado SEM nenhum timeout próprio: handleDRSetup→installVeeam
// chama exec.Command(...).CombinedOutput() no instalador do Veeam sem
// context nenhum — se o instalador travar (prompt inesperado, update
// pendente), commandLoop ficava preso NAQUELE comando pra sempre.
//
// Achado em produção (31/10→01/11/2026): "Gerente" (Metropolitano) e
// "Nutricionista" ficaram dias respondendo heartbeat normal (goroutine
// separada, sendHeartbeat) mas TODO comando — inclusive start-live-session
// de outras sessões — dava 504 "timeout aguardando resposta" no servidor,
// porque a goroutine única de commandLoop nunca mais chamava pollCommands
// depois de travar num comando anterior. Sem restart manual do serviço,
// nunca se recuperava sozinho.
const commandExecutionDeadline = 5 * time.Minute

// runCommandWithDeadline executa fn (tipicamente a.executeCommand) numa
// goroutine separada e devolve o resultado, OU devolve timedOut=true se fn
// não retornar dentro de timeout — sem isso, UM handler que trava pra
// sempre (ver commandExecutionDeadline) trava commandLoop pra sempre com
// ele, impedindo QUALQUER comando futuro (de qualquer tipo, não só o que
// travou) de ser processado.
//
// Se fn eventualmente retornar depois do timeout, a goroutine fica órfã —
// fire-and-forget, mesmo risco já aceito em outros lugares deste pacote
// (ex: SendInput em input_windows.go). Pior caso é 1 goroutine extra viva
// até o serviço reiniciar — nunca pior que o estado atual (travado pra
// sempre, sem nenhuma recuperação automática).
func runCommandWithDeadline(fn func() (string, error), timeout time.Duration) (msg string, err error, timedOut bool) {
	type result struct {
		msg string
		err error
	}
	resultCh := make(chan result, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				resultCh <- result{err: fmt.Errorf("panic: %v", r)}
			}
		}()
		m, e := fn()
		resultCh <- result{msg: m, err: e}
	}()

	select {
	case res := <-resultCh:
		return res.msg, res.err, false
	case <-time.After(timeout):
		return "", fmt.Errorf("comando não respondeu em %s — abandonado", timeout), true
	}
}

func (a *Agent) handleCommand(cmd Command) {
	logInfo(fmt.Sprintf("Executando comando: type=%s id=%s", cmd.Type, cmd.ID))

	msg, err, timedOut := runCommandWithDeadline(func() (string, error) { return a.executeCommand(cmd) }, commandExecutionDeadline)
	success := err == nil

	if timedOut {
		logError(fmt.Sprintf("Comando %s (%s) não respondeu em %s — abandonado, commandLoop segue pro próximo",
			cmd.ID, cmd.Type, commandExecutionDeadline))
	}

	// %.200s nos dois ramos trunca o que vai pro log (companion.log/Event
	// Log) — o ACK abaixo leva msg/err inteiros pro servidor. Sem isso, um
	// payload grande (ex: base64 de JPEG de capture-screenshot, Task 7+9)
	// inundaria o log a cada comando, forçando rotação constante em
	// companion.log e gravação equivalente no Windows Event Log (sem a
	// mesma rotação) — tanto se vier no resultado de sucesso quanto
	// embutido numa mensagem de erro de um handler futuro.
	if err != nil {
		logError(fmt.Sprintf("Comando %s falhou: %.200s", cmd.ID, err.Error()))
		msg = err.Error()
	} else {
		logInfo(fmt.Sprintf("Comando %s OK: %.200s", cmd.ID, msg))
	}

	a.sendCommandAck(cmd.ID, success, msg)
}

// sendCommandAck envia o resultado de um comando ao servidor
// (POST /api/commands/ack). O servidor grava por UPDATE no id, então um
// segundo ACK do mesmo comando sobrescreve o primeiro (usado por
// runPendingReboot pra corrigir o resultado quando o reboot falha).
func (a *Agent) sendCommandAck(commandID string, success bool, msg string) {
	ack := CommandAck{
		CommandID: commandID,
		MachineID: a.cfg.MachineID,
		Token:     a.cfg.Token,
		Success:   success,
		Message:   msg,
	}
	resp, err := a.post("/api/commands/ack", ack)
	if err != nil {
		logWarn(fmt.Sprintf("ACK falhou para comando %s: %v", commandID, err))
		return
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	if resp.StatusCode >= 300 {
		logWarn(fmt.Sprintf("ACK do comando %s rejeitado: HTTP %d", commandID, resp.StatusCode))
	}
}

func (a *Agent) register() error {
	hostname, _ := os.Hostname()
	payload := map[string]string{
		"machineId": a.cfg.MachineID,
		"hostname":  hostname,
		"version":   Version,
	}

	resp, err := a.post("/api/register", payload)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return fmt.Errorf("registro rejeitado: HTTP %d", resp.StatusCode)
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}

	var reg RegisterResponse
	if err := json.Unmarshal(body, &reg); err != nil {
		return err
	}

	a.cfg.Token = reg.Token
	if reg.MachineID != "" {
		a.cfg.MachineID = reg.MachineID
	}
	token, machineID := a.cfg.Token, a.cfg.MachineID
	_ = saveConfigPreservingDiskEdits(a.cfg, func(fresh *Config) {
		fresh.Token = token
		fresh.MachineID = machineID
	})
	logInfo(fmt.Sprintf("Registrado com sucesso. MachineID=%s", a.cfg.MachineID))
	return nil
}

// post faz um POST JSON para o endpoint relativo informado.
func (a *Agent) post(path string, payload interface{}) (*http.Response, error) {
	data, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequest("POST", a.cfg.ServerURL+path, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.cfg.Token)
	req.Header.Set("X-Agent-Version", Version)

	return a.client.Do(req)
}

// hourlySnapshotLoop envia snapshot de métricas a cada hora (24x/dia).
// Aguarda o primeiro heartbeat com sucesso antes de começar.
func (a *Agent) hourlySnapshotLoop() {
	// Espera ter token (até 60s)
	for i := 0; i < 20; i++ {
		if a.cfg.Token != "" {
			break
		}
		time.Sleep(3 * time.Second)
	}
	if a.cfg.Token == "" {
		logWarn("hourlySnapshotLoop: sem token após 60s, abortando")
		return
	}

	// Aguarda 10s para o heartbeat inicial completar antes de enviar snapshot.
	// Evita colisão com o rate-limiter de 5s do endpoint /api/heartbeat.
	time.Sleep(10 * time.Second)

	logInfo(fmt.Sprintf("hourlySnapshotLoop: iniciado (agente v%s)", Version))

	// Primeiro snapshot imediato
	a.sendHourlySnapshot()

	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			func() {
				defer func() {
					if r := recover(); r != nil {
						logError(fmt.Sprintf("hourlySnapshot panic: %v — próxima leitura na hora seguinte", r))
					}
				}()
				a.sendHourlySnapshot()
			}()
		case <-a.stopCh:
			logInfo("hourlySnapshotLoop: encerrado")
			return
		}
	}
}

func (a *Agent) sendHourlySnapshot() {
	metrics, err := collectMetrics()
	if err != nil {
		logWarn(fmt.Sprintf("hourlySnapshot: erro ao coletar métricas: %v", err))
		return
	}

	var ramPct float64
	if metrics.RAMTotalMB > 0 {
		ramPct = round2(float64(metrics.RAMTotalMB-metrics.RAMFreeMB) / float64(metrics.RAMTotalMB) * 100)
	}
	var diskPct float64
	if metrics.DiskTotalGB > 0 {
		diskPct = round2((metrics.DiskTotalGB - metrics.DiskFreeGB) / metrics.DiskTotalGB * 100)
	}

	payload := map[string]interface{}{
		"snapshotTs": time.Now().Unix(),
		"cpuPct":     metrics.CPUPct,
		"ramPct":     ramPct,
		"diskPct":    diskPct,
		"cpuTempC":   metrics.CPUTempC,
	}

	resp, err := a.post("/api/metrics/hourly", payload)
	if err != nil {
		logWarn(fmt.Sprintf("hourlySnapshot: envio falhou (erro de rede): %v", err))
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != 200 {
		body, _ := io.ReadAll(resp.Body)
		logWarn(fmt.Sprintf("hourlySnapshot: servidor rejeitou snapshot (HTTP %d): %s", resp.StatusCode, string(body)))
		return
	}

	logInfo(fmt.Sprintf("hourlySnapshot: OK — cpu=%.1f%% ram=%.1f%% disk=%.1f%% temp=%.1f°C", metrics.CPUPct, ramPct, diskPct, metrics.CPUTempC))
}

func (a *Agent) reportOfflineEvent(offlineAt, onlineAt time.Time) {
	durationMin := onlineAt.Sub(offlineAt).Minutes()
	payload := map[string]interface{}{
		"offlineAt":   offlineAt.Format(time.RFC3339),
		"onlineAt":    onlineAt.Format(time.RFC3339),
		"durationMin": round2(durationMin),
	}
	resp, err := a.post("/api/offline-event", payload)
	if err != nil {
		logWarn(fmt.Sprintf("offlineEvent: envio falhou: %v", err))
		return
	}
	defer resp.Body.Close()
	logInfo(fmt.Sprintf("offlineEvent reportado: %.0f min (desde %s)", durationMin, offlineAt.Format("15:04")))
}

// doTerminateCompanion chama terminateCompanionFn se setado (TestSessionWatchTick),
// senão o método real — único ponto de terminação usado por sessionWatchTick.
// stop()/checkAndUpdate() chamam a.terminateCompanion() direto (nunca
// mockado): rodam só em produção, nunca no teste do estado de sessionWatchTick.
func (a *Agent) doTerminateCompanion() {
	if a.terminateCompanionFn != nil {
		a.terminateCompanionFn()
		return
	}
	a.terminateCompanion()
}

func (a *Agent) stop() {
	close(a.stopCh)
	a.terminateCompanion()
	a.systemCompanion.terminate()
	logInfo("Agente parado.")
}

// terminateCompanionWaitTimeout é quanto terminateCompanion espera o
// processo morrer de verdade (WaitForSingleObject) antes de devolver —
// TerminateProcess só PEDE a terminação, é assíncrono; sem esperar,
// sessionWatchTick lançaria o companion novo enquanto o antigo ainda está
// saindo, e o novo podia perder a corrida pela pipe (FILE_CREATE falha se
// a instância antiga ainda não tiver liberado).
const terminateCompanionWaitTimeout = 5 * time.Second

// waitTimeoutEventCode é o valor que WaitForSingleObject devolve (sem
// err != nil — a chamada em si teve sucesso) quando o timeout expira SEM
// o objeto ser sinalizado, ou seja: o processo não morreu dentro do
// timeout. Checar isso explicitamente, não só err, porque err == nil
// nesse caso (WAIT_TIMEOUT não é erro de chamada de API). windows.WAIT_TIMEOUT
// é syscall.Errno (258), não uint32 — convertido aqui pra comparar direto
// com event (uint32, devolvido por WaitForSingleObject), em vez de
// duplicar o literal 0x102.
const waitTimeoutEventCode = uint32(windows.WAIT_TIMEOUT)

// terminateCompanion mata de fato o processo companion rastreado (se
// houver), espera a morte de verdade, fecha o Job Object desta geração, e
// limpa o estado associado. Sem o TerminateProcess/espera, o companion
// sobrevivia ao relançamento/parada do serviço — ver histórico do finding
// CRÍTICO da revisão final cross-cutting deste plano: o comentário
// original em companion.go (runCompanion) dizia "só encerra morto
// externamente pelo serviço (TerminateProcess)", mas esse TerminateProcess
// nunca existiu de verdade em nenhum lugar do branch. Resultado real: em
// logoff/logon (sessionChanged) e a cada self-update (updater.go:
// checkAndUpdate sai via os.Exit(1), sem passar por stop()), o companion
// antigo ficava órfão rodando pra sempre — e como winio.ListenPipe usa
// FILE_CREATE na 1ª instância (falha se qualquer instância da pipe já
// existir, mesmo de processo não relacionado), o companion NOVO lançado
// depois nunca conseguia abrir a pipe: toda sessão ao vivo/capture-
// screenshot acabava sendo servida pelo companion ÓRFÃO (sessão
// desconectada errada), não pelo novo.
func (a *Agent) terminateCompanion() {
	h := windows.Handle(a.companionHandle.Swap(0))
	a.companionPID.Store(0)
	job := windows.Handle(a.companionJob.Swap(0))

	// TerminateProcess ANTES de fechar o job (não depois): fechar o job
	// primeiro já mata o processo via KILL_ON_JOB_CLOSE, e TerminateProcess
	// num processo que já está morrendo/morto falha com ACCESS_DENIED
	// (documentado pela Microsoft) — logaria WARN em TODO logoff/logon,
	// stop e self-update, mascarando uma falha de TerminateProcess real
	// nesse mesmo log. Com TerminateProcess primeiro, o job só fecha
	// depois do processo já estar confirmadamente morto (ou do timeout).
	//
	// Só chama TerminateProcess se o processo ainda está vivo: chamar num
	// processo que já saiu (ex: ramo de morte rápida em sessionWatchTick,
	// ou !alive em geral) sempre falha com ACCESS_DENIED — era um WARN
	// falso em todo ciclo de morte rápida, mascarando o cenário em que
	// TerminateProcess falha de verdade num processo que AINDA está vivo.
	if h != 0 {
		if isCompanionAlive(h) {
			if err := windows.TerminateProcess(h, 1); err != nil {
				logWarn(fmt.Sprintf("terminateCompanion: TerminateProcess falhou: %v", err))
			}
		}
		if event, err := windows.WaitForSingleObject(h, uint32(terminateCompanionWaitTimeout.Milliseconds())); err != nil {
			logWarn(fmt.Sprintf("terminateCompanion: WaitForSingleObject falhou: %v", err))
		} else if event == waitTimeoutEventCode {
			logWarn(fmt.Sprintf("terminateCompanion: processo não morreu dentro de %s (WAIT_TIMEOUT) — fechando o handle mesmo assim", terminateCompanionWaitTimeout))
		}
		_ = windows.CloseHandle(h)
	}

	if job != 0 {
		_ = windows.CloseHandle(job)
	}
}
