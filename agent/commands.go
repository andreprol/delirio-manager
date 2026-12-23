package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// Command representa um comando recebido do servidor.
type Command struct {
	ID     string          `json:"id"`
	Type   string          `json:"type"`
	Params json.RawMessage `json:"params"`
}

// CommandResponse e a resposta do endpoint GET /api/commands/:machineId
type CommandResponse struct {
	Commands []Command `json:"commands"`
}

// WoLParams contem os parametros do comando wake-on-lan.
type WoLParams struct {
	MAC       string `json:"mac"`
	Broadcast string `json:"broadcast"`
}

// executeCommand despacha o comando para o handler registrado.
func (a *Agent) executeCommand(cmd Command) (string, error) {
	handler, ok := a.commandHandlers()[cmd.Type]
	if !ok {
		return "", fmt.Errorf("tipo de comando desconhecido: %q", cmd.Type)
	}
	return handler(cmd)
}

// commandHandlers retorna o mapa de tipo → handler. Handlers que precisam do
// Agent são métodos ligados; os demais são funções standalone.
func (a *Agent) commandHandlers() map[string]func(Command) (string, error) {
	return map[string]func(Command) (string, error){
		"reboot":                 a.handleReboot,
		"shutdown":               handleShutdown,
		"cancel-shutdown":        a.handleCancelShutdown,
		"wol":                    handleWoL,
		"uninstall":              handleUninstall,
		"update":                 a.handleUpdate,
		"aloha-scan":             handleAlohaScan,
		"aloha-list-nfce-months": handleAlohaListNFCeMonths,
		"aloha-index-nfce-day":   handleAlohaIndexNFCeDay,
		"aloha-find-nfce":        handleAlohaFindNFCe,
		"dr-setup":               a.handleDRSetup,
		"dr-backup-now":          handleDRBackupNow,
		"dr-status":              handleDRStatus,
		"run_powershell":         handleRunPowershell,
		"get_agent_log":          handleGetAgentLog,
		"capture-screenshot":     handleCaptureScreenshot,
		"start-live-session":     a.handleStartLiveSession,
		"stop-live-session":      a.handleStopLiveSession,
	}
}

// ── Comandos de sistema ───────────────────────────────────────────────────────

// runShutdownFn é indireção pra teste (o CI não pode reiniciar a máquina).
var runShutdownFn = runShutdown

// handleReboot reinicia SEM contagem regressiva. Com "/t N" (N>0) o Windows
// mostra ao usuário da loja o aviso "Você está prestes a ser
// desconectado..." durante a contagem; André pediu (21/12/2026) que a
// máquina simplesmente reinicie. "/t 0" não mostra aviso nenhum.
//
// O handler só MARCA o reboot: quem dispara é pollCommands, depois que o
// lote inteiro de comandos rodou e cada ACK já foi enviado (ver
// runPendingReboot). Disparar aqui mesmo cortaria o ACK deste comando e
// qualquer comando seguinte do mesmo lote no meio, deixando-os "sent" pra
// sempre no servidor.
func (a *Agent) handleReboot(cmd Command) (string, error) {
	logInfo(fmt.Sprintf("Comando REBOOT recebido (ID: %s). Reinicio imediato (sem aviso na tela) ao fim do lote de comandos.", cmd.ID))
	a.rebootMu.Lock()
	defer a.rebootMu.Unlock()
	if a.pendingRebootID != "" {
		return fmt.Sprintf("Reboot já pendente (comando %s) -- não duplicado.", a.pendingRebootID), nil
	}
	a.pendingRebootID = cmd.ID
	return "Reinício solicitado (sem aviso na tela).", nil
}

// runPendingReboot dispara o reboot marcado por handleReboot, se houver.
// Roda no fim de pollCommands, com todos os ACKs do lote já enviados. Se o
// shutdown.exe falhar (ex.: erro 1190, já há um desligamento agendado), o
// ACK de sucesso enviado antes é corrigido pra falha -- o servidor aceita
// sobrescrever (ackCommand é UPDATE por id) -- pra o dashboard não mostrar
// "reiniciando" numa máquina que não vai reiniciar.
func (a *Agent) runPendingReboot() {
	a.rebootMu.Lock()
	id := a.pendingRebootID
	a.pendingRebootID = ""
	a.rebootMu.Unlock()
	if id == "" {
		return
	}
	logInfo(fmt.Sprintf("Disparando reboot imediato (comando %s).", id))
	if err := runShutdownFn("/r", 0); err != nil {
		logError(fmt.Sprintf("reboot (comando %s) falhou: %v", id, err))
		a.sendCommandAck(id, false, fmt.Sprintf("reboot falhou: %v", err))
	}
}

func handleShutdown(cmd Command) (string, error) {
	logInfo(fmt.Sprintf("Comando SHUTDOWN recebido (ID: %s). Desligamento em 30s.", cmd.ID))
	if err := runShutdown("/s", 30); err != nil {
		return "", fmt.Errorf("shutdown falhou: %w", err)
	}
	return "Shutdown agendado em 30 segundos.", nil
}

// handleCancelShutdown cancela um shutdown/reboot agendado. O reboot agora
// é imediato (ver handleReboot) e só dispara no fim do lote, então um
// cancel-shutdown no mesmo lote cancela o reboot ainda pendente aqui -- o
// "shutdown /a" falharia (nada agendado no Windows ainda) e o reboot
// dispararia contra o cancelamento explícito do operador.
func (a *Agent) handleCancelShutdown(_ Command) (string, error) {
	a.rebootMu.Lock()
	cancelled := a.pendingRebootID
	a.pendingRebootID = ""
	a.rebootMu.Unlock()
	if cancelled != "" {
		logInfo(fmt.Sprintf("Reboot pendente (comando %s) cancelado antes de disparar.", cancelled))
		return "Reboot pendente cancelado.", nil
	}
	if err := exec.Command("shutdown", "/a").Run(); err != nil {
		return "", fmt.Errorf("cancelar shutdown falhou: %w", err)
	}
	logInfo("Shutdown/reboot cancelado.")
	return "Shutdown cancelado.", nil
}

func handleUninstall(cmd Command) (string, error) {
	logInfo(fmt.Sprintf("Comando UNINSTALL recebido (ID: %s). Desinstalando agente...", cmd.ID))
	go func() {
		time.Sleep(2 * time.Second) // aguarda ACK ser enviado antes de encerrar
		exePath, _ := os.Executable()
		installDir := filepath.Dir(exePath)
		_ = uninstallService()
		// Deleta a pasta apos o processo encerrar (processo atual segura o exe)
		exec.Command("cmd", "/c", //nolint:errcheck
			fmt.Sprintf(`timeout /t 4 /nobreak >nul && rmdir /s /q "%s"`, installDir),
		).Start() //nolint:errcheck
		os.Exit(0)
	}()
	return "Desinstalando agente. Maquina sera removida em instantes.", nil
}

// ── Atualização ───────────────────────────────────────────────────────────────

func (a *Agent) handleUpdate(cmd Command) (string, error) {
	var params struct {
		Version string `json:"version"`
		SHA256  string `json:"sha256"`
	}
	if err := json.Unmarshal(cmd.Params, &params); err != nil || params.Version == "" {
		return "", fmt.Errorf("params de update invalidos")
	}
	logInfo(fmt.Sprintf("Comando UPDATE: versao alvo %s", params.Version))
	if !isNewerVersion(params.Version, Version) {
		return fmt.Sprintf("Update ignorado: v%s nao e maior que a atual v%s", params.Version, Version), nil
	}
	if !isValidSHA256(params.SHA256) {
		return "", fmt.Errorf("update recusado: sha256 ausente ou invalido (nada foi baixado)")
	}
	// maybeStartUpdate roda em goroutine (ACK sai antes do os.Exit) e divide o
	// guard "updating" com o caminho do heartbeat — nunca 2 downloads juntos.
	info := UpdateInfo{Version: params.Version, SHA256: params.SHA256}
	if !a.backoff().allow(updateKey(info), time.Now()) {
		return fmt.Sprintf("Update adiado: tentativa anterior falhou, backoff ate %s", a.backoff().nextAttempt().Local().Format("02/01 15:04")), nil
	}
	if !a.maybeStartUpdate(info) {
		return "Update ja em andamento nesta maquina", nil
	}
	return fmt.Sprintf("Iniciando atualizacao para v%s", params.Version), nil
}

// ── Wake-on-LAN ───────────────────────────────────────────────────────────────

func handleWoL(cmd Command) (string, error) {
	var params WoLParams
	if err := json.Unmarshal(cmd.Params, &params); err != nil {
		return "", fmt.Errorf("params WoL invalidos: %w", err)
	}
	if params.Broadcast == "" {
		params.Broadcast = localBroadcast()
	}
	logInfo(fmt.Sprintf("Comando WOL: MAC=%s broadcast=%s", params.MAC, params.Broadcast))
	if err := sendMagicPacket(params.MAC, params.Broadcast); err != nil {
		return "", fmt.Errorf("WoL falhou: %w", err)
	}
	return fmt.Sprintf("Magic packet enviado para %s", params.MAC), nil
}

// ── Aloha / NF-Ce ─────────────────────────────────────────────────────────────

func handleAlohaScan(cmd Command) (string, error) {
	logInfo(fmt.Sprintf("Comando ALOHA-SCAN recebido (ID: %s). Escaneando C:\\Bootdrv...", cmd.ID))
	data, err := json.Marshal(scanAloha())
	if err != nil {
		return "", fmt.Errorf("erro ao serializar scan Aloha: %w", err)
	}
	return string(data), nil
}

func handleAlohaListNFCeMonths(_ Command) (string, error) {
	logInfo("Comando ALOHA-LIST-NFCE-MONTHS recebido")
	data, err := json.Marshal(listNFCeMonths())
	if err != nil {
		return "", fmt.Errorf("erro ao serializar meses NF-Ce: %w", err)
	}
	return string(data), nil
}

func handleAlohaIndexNFCeDay(cmd Command) (string, error) {
	var params struct {
		Month string `json:"month"` // "YYYY-MM"
		Day   string `json:"day"`   // "01"
	}
	if err := json.Unmarshal(cmd.Params, &params); err != nil {
		return "", fmt.Errorf("params aloha-index-nfce-day invalidos: %w", err)
	}
	if params.Month == "" || params.Day == "" {
		return "", fmt.Errorf("month e day obrigatorios")
	}
	logInfo(fmt.Sprintf("Comando ALOHA-INDEX-NFCE-DAY: month=%s day=%s", params.Month, params.Day))
	s, err := nfceRecordToJSON(indexNFCeDay(params.Month, params.Day))
	if err != nil {
		return "", fmt.Errorf("erro ao serializar index NF-Ce: %w", err)
	}
	return s, nil
}

func handleAlohaFindNFCe(cmd Command) (string, error) {
	var params FindNFCeParams
	if err := json.Unmarshal(cmd.Params, &params); err != nil {
		return "", fmt.Errorf("params aloha-find-nfce invalidos: %w", err)
	}
	if params.Date == "" {
		return "", fmt.Errorf("aloha-find-nfce: date obrigatorio")
	}
	logInfo(fmt.Sprintf("Comando ALOHA-FIND-NFCE: date=%s total=%.2f", params.Date, params.Total))
	data, err := json.Marshal(findNFCeForOrder(params))
	if err != nil {
		return "", fmt.Errorf("erro ao serializar resultado find-nfce: %w", err)
	}
	return string(data), nil
}

// ── Disaster Recovery ─────────────────────────────────────────────────────────

func (a *Agent) handleDRSetup(cmd Command) (string, error) {
	// Guard de reentrância — achado 🔴 do code-reviewer: installVeeam (abaixo)
	// chama exec.Command sem timeout/context; se travar, runCommandWithDeadline
	// (agent.go) abandona o comando em 5min mas a goroutine/processo real
	// continuam rodando. Sem este guard, o operador reagindo ao timeout
	// disparando um 2º dr-setup faria 2 instalações reais concorrentes
	// escrevendo no MESMO path fixo do instalador (veeamInstallerDir) —
	// uma pode apagar o arquivo enquanto a outra ainda o executa.
	if !a.drSetupInProgress.CompareAndSwap(false, true) {
		return "", fmt.Errorf("dr-setup: já existe uma instalação em andamento nesta máquina — aguarde terminar")
	}
	defer a.drSetupInProgress.Store(false)

	var creds DrCreds
	if err := json.Unmarshal(cmd.Params, &creds); err != nil {
		return "", fmt.Errorf("params dr-setup inválidos: %w", err)
	}
	if creds.AzureAccount == "" || creds.SASToken == "" {
		return "", fmt.Errorf("dr-setup: azure_account e sas_token obrigatórios")
	}
	logInfo(fmt.Sprintf("DR-SETUP recebido (cmd %s). Instalando Veeam...", cmd.ID))
	if err := installVeeam(a.cfg.ServerURL); err != nil {
		invalidateDRCache()
		return "", fmt.Errorf("installVeeam: %w", err)
	}
	logInfo("DR-SETUP: Veeam instalado. Configurando job...")
	if err := configureJob(creds); err != nil {
		invalidateDRCache()
		return "", fmt.Errorf("configureJob: %w", err)
	}
	s := readStatus()
	setDRStatusCache(s)
	result, _ := json.Marshal(map[string]interface{}{
		"veeam_version": s.VeeamVersion,
		"setup_ok":      true,
	})
	return string(result), nil
}

func handleDRBackupNow(cmd Command) (string, error) {
	logInfo(fmt.Sprintf("DR-BACKUP-NOW recebido (cmd %s)", cmd.ID))
	if err := triggerBackupNow(); err != nil {
		return "", fmt.Errorf("triggerBackupNow: %w", err)
	}
	invalidateDRCache()
	return `{"job_started":true}`, nil
}

func handleDRStatus(cmd Command) (string, error) {
	logInfo(fmt.Sprintf("DR-STATUS recebido (cmd %s)", cmd.ID))
	s := readStatus()
	setDRStatusCache(s)
	data, err := json.Marshal(s)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// ── Execução remota ───────────────────────────────────────────────────────────

func handleRunPowershell(cmd Command) (string, error) {
	var params struct {
		Script string `json:"script"`
	}
	if err := json.Unmarshal(cmd.Params, &params); err != nil || strings.TrimSpace(params.Script) == "" {
		return "", fmt.Errorf("run_powershell: parametro 'script' obrigatorio")
	}
	logInfo(fmt.Sprintf("Comando RUN_POWERSHELL recebido (ID: %s). Script: %.80s", cmd.ID, params.Script))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx,
		"powershell.exe", "-NonInteractive", "-NoProfile", "-Command", params.Script,
	).CombinedOutput()
	output := strings.TrimSpace(string(out))
	if len(output) > 8000 {
		output = output[:8000] + "\n[truncado]"
	}
	if err != nil {
		return output, fmt.Errorf("powershell saiu com erro: %w", err)
	}
	return output, nil
}

func handleGetAgentLog(cmd Command) (string, error) {
	var params struct {
		Lines int `json:"lines"`
	}
	_ = json.Unmarshal(cmd.Params, &params)
	if params.Lines <= 0 || params.Lines > 500 {
		params.Lines = 100
	}
	logInfo(fmt.Sprintf("Comando GET_AGENT_LOG recebido (ID: %s). Últimas %d linhas.", cmd.ID, params.Lines))
	if logFilePath == "" {
		return "", fmt.Errorf("get_agent_log: logger não inicializado")
	}
	raw, err := os.ReadFile(logFilePath)
	if err != nil {
		return "", fmt.Errorf("get_agent_log: %w", err)
	}
	logLines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	if len(logLines) > params.Lines {
		logLines = logLines[len(logLines)-params.Lines:]
	}
	return strings.Join(logLines, "\n"), nil
}

// ── Sessão ao vivo (start/stop) ───────────────────────────────────────────────

// featureLiveAccessFlag é setado 1x, na inicialização de cada processo, a
// partir do featureLiveAccess do config.json QUE AQUELE PROCESSO carregou —
// serviço via a.cfg (agent.go, Run()), companion via loadConfigReadOnly
// (companion.go, runCompanion()). Os dois processos leem o MESMO
// config.json do disco, então sempre concordam sem nenhuma propagação
// manual entre eles — diferente da era env-var (os.Getenv), que exigia
// injectFeatureFlagIntoEnvBlock (removido, session_windows.go) só pra
// replicar o valor do serviço pro companion via CreateProcessAsUser.
var featureLiveAccessFlag bool

// setFeatureLiveAccessEnabled é chamada 1x por processo, logo após o load
// do config.json — nunca direto por quem só quer LER a flag (use
// featureLiveAccessEnabled pra isso).
func setFeatureLiveAccessEnabled(v bool) {
	featureLiveAccessFlag = v
}

// featureLiveAccessEnabled confere a mesma flag que gateia sessionWatchLoop
// (agent.go) e activityReportLoop (companion.go). Os 3 handlers que falam
// com o companion via pipe (capture-screenshot, start/stop-live-session)
// checam isso ANTES de chamar sendPipeRequestFn/requestScreenshotFromCompanionFn:
// com a flag desligada neste agente (rollout parcial, ou servidor ligou a
// flag antes da frota inteira atualizar), sessionWatchLoop nunca lança o
// companion — então a pipe nunca tem servidor, e sem este check cada
// comando desses bloquearia o processamento sequencial de QUALQUER outro
// comando (handleCommand, agent.go) pelos pipeHandlerDeadline (10s) inteiros
// de retry fútil, em vez de falhar na hora com um erro claro.
func featureLiveAccessEnabled() bool {
	return featureLiveAccessFlag
}

// featureSessionZeroCaptureFlag: mesmo padrão de featureLiveAccessFlag
// acima, flag separada e independente — FeatureLiveAccess liga o Acesso
// Remoto em si (companion), esta liga especificamente o modo
// session-zero (serviço captura/injeta direto, sem companion, quando não
// há sessão interativa). Só o SERVIÇO lê isso de verdade (o companion só
// existe quando JÁ há sessão interativa, logo nunca entra em modo
// session-zero) — ainda assim setada no mesmo lugar/padrão por
// uniformidade e pra não exigir um load de config diferente só pra isto.
var featureSessionZeroCaptureFlag bool

func setFeatureSessionZeroCaptureEnabled(v bool) {
	featureSessionZeroCaptureFlag = v
}

func featureSessionZeroCaptureEnabled() bool {
	return featureSessionZeroCaptureFlag
}

// handleStartLiveSession repassa o pedido de sessão ao vivo pro companion
// via pipe local. Não repassa ServerURL na mensagem — pipeMessage nem tem
// esse campo (removido): a pipe aceita conexões de qualquer processo do
// mesmo usuário (ver pipeSecurityDescriptor), então nunca fez sentido
// confiar num serverURL vindo dela; o companion usa o cfg LOCAL dele
// próprio (loadConfigReadOnly, nunca init()+loadConfig() — isso
// reintroduziria a race de escrita concorrente em config.json que motivou
// loadConfigReadOnly() na Task 1 deste plano). Método ligado a *Agent por
// histórico (chegou a precisar de a.cfg.ServerURL antes desse campo ser
// removido do protocolo) — inofensivo manter assim.
func (a *Agent) handleStartLiveSession(cmd Command) (string, error) {
	var params struct {
		SessionID      string `json:"sessionId"`
		Mode           string `json:"mode"`
		CompanionToken string `json:"companionToken"`
	}
	if err := json.Unmarshal(cmd.Params, &params); err != nil {
		return "", fmt.Errorf("start-live-session: params inválidos: %w", err)
	}
	if params.SessionID == "" {
		return "", fmt.Errorf("start-live-session: sessionId obrigatório e ausente")
	}
	if !featureLiveAccessEnabled() {
		return "", fmt.Errorf("start-live-session: FEATURE_LIVE_ACCESS desabilitada neste agente")
	}
	logInfo(fmt.Sprintf("Comando START-LIVE-SESSION recebido (ID: %s, mode: %s).", cmd.ID, params.Mode))

	// a.hasLiveCompanion(): achado do item 1 (acesso remoto sem sessão
	// Windows interativa, 14/11/2026) -- sem companion vivo AGORA (tela de
	// login/lock/UAC/boot, ou companion ainda não teve tempo de nascer),
	// o caminho de sempre (pipe) falharia de cara (ninguém escutando do
	// outro lado). Com FEATURE_SESSION0_CAPTURE ligada, o serviço lança o
	// companion SYSTEM na sessão do console e a sessão roda nele.
	msg := pipeMessage{
		Type: "start-live-session", RequestID: generateUUID(),
		SessionID: params.SessionID, Mode: params.Mode, CompanionToken: params.CompanionToken,
	}
	if !a.hasLiveCompanion() {
		return a.startLiveSessionWithoutUserCompanion(msg)
	}
	if out, ok := a.startLiveSessionWhileLocked(msg); ok {
		return out, nil
	}

	gen := a.companionGen.Load()
	if _, err := sendPipeRequestFn(msg, pipeHandlerDeadline); err != nil {
		return "", fmt.Errorf("start-live-session: %w", err)
	}
	// Registrada pro roteador (livehandoff_windows.go): se a máquina bloquear
	// ou o companion morrer no logoff/reinício, a sessão passa pro companion
	// SYSTEM. Só com a flag: sem ela não há companion SYSTEM.
	if featureSessionZeroCaptureEnabled() {
		a.liveHandoff.track(msg, ownerUser, gen, time.Now())
	}
	return "Sessão ao vivo iniciada no companion.", nil
}

// startLiveSessionWithoutUserCompanion: sem companion do usuário vivo AGORA
// (tela de login/bloqueio, boot, ou companion ainda nascendo), a sessão vai
// pro companion SYSTEM.
func (a *Agent) startLiveSessionWithoutUserCompanion(msg pipeMessage) (string, error) {
	if !featureSessionZeroCaptureEnabled() {
		return "", fmt.Errorf("start-live-session: sem companion ativo e FEATURE_SESSION0_CAPTURE desabilitada neste agente")
	}
	// Usuário logado com a tela bloqueada e o companion dele ainda não
	// nasceu (ex.: o Windows loga e bloqueia sozinho depois de
	// atualização/reinício -- visto ao vivo 21/12/2026): tela de
	// bloqueio pelo companion SYSTEM, com a mesma trava de sempre.
	if out, ok := a.startLiveSessionWhileLocked(msg); ok {
		return out, nil
	}
	// Companion SYSTEM na sessão do console (21/12/2026): o serviço, na
	// sessão 0, só via um display vazio (tela preta) -- ver
	// companion_system_windows.go.
	if err := a.systemCompanion.startLiveSession(msg); err != nil {
		return "", fmt.Errorf("start-live-session (companion SYSTEM): %w", err)
	}
	// Registrada: quando alguém logar, volta pro companion do usuário
	// (livehandoff_windows.go).
	a.liveHandoff.track(msg, ownerSystem, 0, time.Now())
	return "Sessão ao vivo iniciada no companion SYSTEM (sem sessão interativa).", nil
}

// startLiveSessionWhileLocked: máquina bloqueada com usuário logado -- o
// companion do usuário só veria preto (não alcança a tela de bloqueio), então
// a sessão abre direto no companion SYSTEM (com a trava RequireWinlogon). Se
// o SYSTEM recusar, segue pelo companion do usuário (como era antes).
func (a *Agent) startLiveSessionWhileLocked(msg pipeMessage) (string, bool) {
	if !featureSessionZeroCaptureEnabled() || !a.screenLocked() {
		return "", false
	}
	if err := a.systemCompanion.handoffLiveSession(msg, func() bool { return true }); err != nil {
		logWarn(fmt.Sprintf("start-live-session: máquina bloqueada, mas o companion SYSTEM recusou (%v) -- seguindo pelo caminho comum", err))
		return "", false
	}
	a.liveHandoff.track(msg, ownerSystem, 0, time.Now())
	return "Sessão ao vivo iniciada no companion SYSTEM (máquina bloqueada).", true
}

// handleStopLiveSession: uma sessão iniciada em modo session-zero precisa
// ser encerrada chamando stopLiveSessionFn AQUI no serviço (stopLiveSession
// é local ao processo, mapa liveSessions em livesession_windows.go), não
// via pipe pro companion (que nunca a iniciou, e pode nem existir) -- ver
// comentário em isLiveSessionActive logo abaixo pro porquê de consultar
// isso em vez de a.hasLiveCompanion().
func (a *Agent) handleStopLiveSession(cmd Command) (string, error) {
	var params struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(cmd.Params, &params); err != nil {
		return "", fmt.Errorf("stop-live-session: params inválidos: %w", err)
	}
	if params.SessionID == "" {
		return "", fmt.Errorf("stop-live-session: sessionId obrigatório e ausente")
	}
	if !featureLiveAccessEnabled() {
		return "", fmt.Errorf("stop-live-session: FEATURE_LIVE_ACCESS desabilitada neste agente")
	}
	logInfo(fmt.Sprintf("Comando STOP-LIVE-SESSION recebido (ID: %s).", cmd.ID))
	// Antes de tudo: o dashboard encerrou, nenhuma troca pendente pode
	// ressuscitar a sessão em outro companion depois disto (ver finish em
	// livehandoff_windows.go).
	a.liveHandoff.untrack(params.SessionID)

	// isLiveSessionActive(params.SessionID), NÃO a.hasLiveCompanion() --
	// achado 🔴 CRÍTICO do code-reviewer: hasLiveCompanion() reflete o
	// estado ATUAL do companion, que sessionWatchTick (goroutine própria,
	// a cada 15s) pode mudar a qualquer momento depois do START -- no
	// caso de uso principal desta feature (operador olhando a tela de
	// login, usuário loga DURANTE a sessão), um companion podia nascer
	// entre o start (session-zero) e o stop, fazendo o stop decidir pelo
	// caminho da pipe -- que vai pro mapa liveSessions de OUTRO processo
	// (o companion), que nunca teve essa sessionID: a sessão session-zero
	// real (goroutine rodando, WS aberto, ainda injetando mouse/teclado)
	// nunca seria parada de verdade, ficando órfã. isLiveSessionActive
	// consulta o registro gravado NO START (liveSessionHandle.sessionZero,
	// ver livesession_windows.go) -- só pergunta "este processo (serviço)
	// tem uma sessão local com essa sessionID", nunca reavalia a condição
	// que levou a ela existir.
	// Aberta no companion SYSTEM: mesma lógica de "registro gravado no
	// START" -- nunca reavaliar se há companion de usuário agora.
	if a.systemCompanion.owns(params.SessionID) {
		a.systemCompanion.stopLiveSession(params.SessionID)
		// Troca recente do usuário pro SYSTEM: garante que não ficou nada
		// no companion do usuário (sem sessão lá é no-op).
		if featureSessionZeroCaptureEnabled() && a.hasLiveCompanion() {
			stopOnUserCompanion(params.SessionID)
		}
		return "Sessão ao vivo encerrada (companion SYSTEM).", nil
	}
	if isLiveSessionActive(params.SessionID) {
		stopLiveSessionFn(params.SessionID)
		return "Sessão ao vivo encerrada (modo session-zero).", nil
	}

	_, err := sendPipeRequestFn(pipeMessage{
		Type: "stop-live-session", RequestID: generateUUID(), SessionID: params.SessionID,
	}, pipeHandlerDeadline)
	if err != nil {
		return "", fmt.Errorf("stop-live-session: %w", err)
	}
	return "Sessão ao vivo encerrada.", nil
}

// ── Captura de tela ───────────────────────────────────────────────────────────

// requestScreenshotFromCompanionFn pede 1 frame pro companion via IPC local
// (named pipe, ver pipe_windows.go) e aguarda a resposta. Var (não const)
// pra ser mockável em teste — os testes deste pacote hoje mockam ela
// diretamente em vez de exercitar sendPipeRequest/listenPipe de ponta a
// ponta (ver TestHandleCaptureScreenshot* em commands_test.go).
//
// É var global de pacote, não campo de *Agent: nenhum teste deste pacote usa
// t.Parallel() hoje, mas qualquer teste futuro que adicione isso enquanto
// mocka esta var corromperia silenciosamente outros testes do pacote — se
// algum refactor futuro tiver motivo pra tocar aqui, considerar migrar pra
// um campo injetado em Agent (mesmo padrão de a.handleUpdate/a.handleDRSetup)
// pra eliminar o estado global. Decisão desta task: manter como var global,
// já que não há necessidade concreta de paralelismo nos testes hoje.
//
// O timeout usa pipeHandlerDeadline (pipe_windows.go) — o mesmo valor que o
// SERVIDOR da pipe (companion, listenPipe) usa pra limitar quanto tempo
// espera por handler — pra não divergir os dois lados silenciosamente caso
// um seja ajustado sem o outro.
var requestScreenshotFromCompanionFn = func() ([]byte, error) {
	resp, err := sendPipeRequest(pipeMessage{Type: "capture-screenshot", RequestID: generateUUID()}, pipeHandlerDeadline)
	if err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(resp.ResultJPEGBase64)
}

func handleCaptureScreenshot(cmd Command) (string, error) {
	if !featureLiveAccessEnabled() {
		return "", fmt.Errorf("capture-screenshot: FEATURE_LIVE_ACCESS desabilitada neste agente")
	}
	logInfo(fmt.Sprintf("Comando CAPTURE-SCREENSHOT recebido (ID: %s).", cmd.ID))
	jpegBytes, err := requestScreenshotFromCompanionFn()
	if err != nil {
		return "", fmt.Errorf("capture-screenshot: %w", err)
	}
	if len(jpegBytes) == 0 {
		// Sem este check, (nil, nil) do companion seria aceito como sucesso
		// (EncodeToString(nil) == "") e o ACK sairia Success:true com
		// Message:"" — sucesso fantasma sem nenhum sinal de erro.
		return "", fmt.Errorf("capture-screenshot: companion retornou payload vazio")
	}
	return base64.StdEncoding.EncodeToString(jpegBytes), nil
}

// ── Utilitários ───────────────────────────────────────────────────────────────

func runShutdown(flag string, delaySecs int) error {
	return exec.Command("shutdown", shutdownArgs(flag, delaySecs)...).Run()
}

// shutdownArgs monta os argumentos do shutdown.exe. Com "/t" > 0 o Windows
// já implica "/f" (fecha apps sem perguntar); com "/t 0" NÃO implica, e um
// app com trabalho não salvo seguraria o reboot na tela "aplicativos
// impedindo a reinicialização" -- máquina remota presa sem ninguém pra
// clicar. Por isso "/f" explícito quando não há contagem, mantendo o mesmo
// comportamento de fechar apps que o "/t 30" antigo tinha.
func shutdownArgs(flag string, delaySecs int) []string {
	args := []string{flag, "/t", fmt.Sprintf("%d", delaySecs)}
	if delaySecs == 0 {
		args = append(args, "/f")
	}
	return append(args, "/c", "Delirio Manager: manutencao remota")
}
