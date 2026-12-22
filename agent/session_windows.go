package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type wtsSessionState uint32

const (
	wtsStateActive       wtsSessionState = 0
	wtsStateConnected    wtsSessionState = 1
	wtsStateDisconnected wtsSessionState = 4
)

type sessionInfo struct {
	ID    uint32
	State wtsSessionState
	// WinStationName: "" pra sessão que estava no console físico e
	// desconectou (o Windows libera o nome "Console" quando ninguém está
	// conectado nela), "RDP-Tcp#N" (ou qualquer outro nome não-vazio) pra
	// sessão remota (RDP/outra ferramenta) que desconectou sem logoff —
	// usado por pickReconnectableSession pra nunca confundir as duas (ver
	// finding 🔴 do code-reviewer, 31/10/2026).
	WinStationName string
}

// pickActiveSession escolhe a sessão WTS_ACTIVE (usuário efetivamente
// logado e com desktop visível) numa lista de sessões. Sem sessão ativa
// (ex: tela de login, máquina travada), retorna ok=false — não lança o
// companion nesse caso.
func pickActiveSession(sessions []sessionInfo) (uint32, bool) {
	for _, s := range sessions {
		if s.State == wtsStateActive {
			return s.ID, true
		}
	}
	return 0, false
}

// pickReconnectableSession escolhe uma sessão Disconnected (não Active —
// já coberta por pickActiveSession) que estava no CONSOLE FÍSICO antes de
// desconectar. Achado em produção 31/10/2026 (DANIELA-ESC e Bruno): sessão
// do usuário ficou presa em Disconnected por horas (tela/energia desligou
// sem logoff) e pickActiveSession nunca achava candidato — companion nunca
// relançava até alguém tocar fisicamente a máquina.
//
// Duas restrições deliberadas (findings 🔴/🟠 do code-reviewer, 31/10/2026):
//  1. Só WinStationName == "" — é assim que a sessão do console aparece
//     depois de desconectar (o Windows libera o nome "Console"). Uma
//     sessão RDP abandonada sem logoff MANTÉM seu nome ("RDP-Tcp#N") até
//     ser fechada — essa condição a exclui sempre, nunca puxando pro
//     console físico da loja a sessão de outra pessoa (ex: suporte de TI
//     que saiu do RDP sem logoff).
//  2. Só wtsStateDisconnected, não wtsStateConnected — Connected pode ser
//     uma conexão remota em handshake (RDP conectando); só o caso
//     Disconnected foi validado ao vivo.
//
// Sessão 0 (Services, sempre não-interativa) nunca é candidata — reconectar
// ela ao console não tem usuário nenhum atrás, só ruído.
func pickReconnectableSession(sessions []sessionInfo) (uint32, bool) {
	for _, s := range sessions {
		if s.ID != 0 && s.State == wtsStateDisconnected && s.WinStationName == "" {
			return s.ID, true
		}
	}
	return 0, false
}

// reconnectSessionToConsole chama tscon.exe pra reconectar sessionID ao
// console físico — mesmo comando confirmado manualmente ao vivo em
// 31/10/2026 (`tscon <id> /dest:console`, via run_powershell, DANIELA-ESC e
// Bruno: as duas sessões voltaram de Disconnected pra Ativo sem logoff, sem
// perder nenhum trabalho — é o mesmo efeito de alguém tocar teclado/mouse
// fisicamente na máquina). Não lança o companion aqui: o chamador
// (sessionWatchTick) só vê o resultado no PRÓXIMO tick, quando
// pickActiveSession já encontra a sessão Active de verdade.
func reconnectSessionToConsole(sessionID uint32) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// Caminho absoluto, não deixa o PATH do processo SYSTEM resolver —
	// achado 🟠 do code-reviewer: um diretório gravável por usuário não-admin
	// no PATH do sistema (erro de instalação de terceiros) poderia plantar um
	// "tscon.exe" malicioso que rodaria com privilégio SYSTEM.
	systemRoot := os.Getenv("SystemRoot")
	if systemRoot == "" {
		systemRoot = `C:\Windows`
	}
	tsconPath := systemRoot + `\System32\tscon.exe`
	out, err := exec.CommandContext(ctx, tsconPath, strconv.FormatUint(uint64(sessionID), 10), "/dest:console").CombinedOutput()
	if err != nil {
		return fmt.Errorf("tscon falhou: %w (saida: %s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

//nolint:unused // ligado pela Task 5 (enumerateSessions chama WTSEnumerateSessionsW de verdade)
var (
	wtsapi32                        = syscall.NewLazyDLL("wtsapi32.dll")
	procWTSEnumerateSessionsW       = wtsapi32.NewProc("WTSEnumerateSessionsW")
	procWTSFreeMemory               = wtsapi32.NewProc("WTSFreeMemory")
	procWTSQuerySessionInformationW = wtsapi32.NewProc("WTSQuerySessionInformationW")
)

//nolint:unused // ligado pela Task 5 (campo raw devolvido por WTSEnumerateSessionsW)
type wtsSessionInfoRaw struct {
	SessionID      uint32
	WinStationName *uint16
	State          uint32
}

// enumerateSessions chama WTSEnumerateSessionsW de verdade — não testável
// em CI (exige contexto SYSTEM real). Verificar manualmente. Ainda não é
// chamada por nada: a Task 5 liga o fio (chama enumerateSessions e passa
// o resultado pra pickActiveSession).
//
//nolint:unused // ligado pela Task 5
func enumerateSessions() ([]sessionInfo, error) {
	// pSessionInfo é declarado como ponteiro real (não uintptr) pro Windows
	// escrever o endereço retornado diretamente nele — isso evita o
	// round-trip uintptr->unsafe.Pointer que o `go vet` (unsafeptr) rejeita
	// como "possible misuse of unsafe.Pointer".
	var pSessionInfo *wtsSessionInfoRaw
	var count uint32

	ret, _, err := procWTSEnumerateSessionsW.Call(
		0, // WTS_CURRENT_SERVER_HANDLE
		0, 1,
		uintptr(unsafe.Pointer(&pSessionInfo)),
		uintptr(unsafe.Pointer(&count)),
	)
	if ret == 0 {
		return nil, fmt.Errorf("WTSEnumerateSessionsW falhou: %w", err)
	}
	defer procWTSFreeMemory.Call(uintptr(unsafe.Pointer(pSessionInfo))) //nolint:errcheck

	// Teto de sanidade: WTSEnumerateSessionsW nunca devolve milhares de
	// sessões numa máquina real (cada uma é um login RDP/console ativo).
	// Sem este check, um count implausível (corrupção de ABI, bug de driver)
	// faria unsafe.Slice/make tentar alocar/iterar um array gigante e
	// panicar, derrubando o processo companion inteiro na máquina.
	const maxPlausibleSessions = 4096
	if count > maxPlausibleSessions {
		return nil, fmt.Errorf("WTSEnumerateSessionsW devolveu count implausível: %d", count)
	}

	rawSlice := unsafe.Slice(pSessionInfo, count)
	sessions := make([]sessionInfo, 0, count)
	for _, raw := range rawSlice {
		sessions = append(sessions, sessionInfo{
			ID:             raw.SessionID,
			State:          wtsSessionState(raw.State),
			WinStationName: windows.UTF16PtrToString(raw.WinStationName),
		})
	}
	return sessions, nil
}

// shouldRelaunchCompanion decide se o companion precisa ser (re)lançado:
// se não está vivo, ou se a sessão ativa mudou desde o último lançamento
// (logoff/logon — o companion antigo ficou órfão numa sessão que já não
// é mais a ativa).
func shouldRelaunchCompanion(companionAlive bool, sessionChanged bool) bool {
	return !companionAlive || sessionChanged
}

// tokenAccessForCreateProcessAsUser é o conjunto de direitos que o token
// primário duplicado precisa ter pra CreateProcessAsUser funcionar.
// TOKEN_QUERY, TOKEN_DUPLICATE e TOKEN_ASSIGN_PRIMARY são os 3 documentados
// pela Microsoft como exigidos no parâmetro hToken de CreateProcessAsUser —
// faltar TOKEN_ASSIGN_PRIMARY em particular é a causa clássica de
// CreateProcessAsUserW falhar com ERROR_PRIVILEGE_NOT_HELD/ACCESS_DENIED.
// TOKEN_ADJUST_DEFAULT e TOKEN_ADJUST_SESSIONID são superset defensivo (não
// estritamente necessários pra este fluxo, que não chama SetTokenInformation
// pra ajustar sessão/DACL manualmente — WTSQueryUserToken já amarra o token
// à sessão certa), mantidos por serem inofensivos e comuns em exemplos
// equivalentes. Cada direito é nomeado explicitamente em vez de usar
// MAXIMUM_ALLOWED (que dependeria do ACL do token de origem).
const tokenAccessForCreateProcessAsUser = windows.TOKEN_QUERY |
	windows.TOKEN_ASSIGN_PRIMARY |
	windows.TOKEN_DUPLICATE |
	windows.TOKEN_ADJUST_DEFAULT |
	windows.TOKEN_ADJUST_SESSIONID

// createCompanionJobObject cria um Job Object sem nome com
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE — qualquer processo atribuído a ele
// (via AssignProcessToJobObject em launchCompanion) morre junto quando o
// handle do job é fechado. Como o handle só existe na tabela de handles do
// próprio SERVIÇO, fechar — explicitamente (terminateCompanion, a cada
// relançamento/stop), ou implicitamente quando o processo do serviço
// termina de QUALQUER forma (crash, kill externo, SCM matando por timeout)
// — mata o companion junto, sem depender de nenhum código de cleanup
// rodar antes.
//
// Um job NOVO é criado a cada chamada de launchCompanion (não 1 job
// reusado pra vida inteira do serviço) de propósito: a documentação da
// Microsoft pra CreateJobObject diz que um job fica "sem sessão" até o
// PRIMEIRO AssignProcessToJobObject, e passa a ficar associado à sessão
// desse primeiro processo — reusar o mesmo job entre relançamentos em
// SESSÕES DIFERENTES (logoff/logon pra outro usuário) arriscaria o
// AssignProcessToJobObject do companion novo falhar por mismatch de
// sessão com o companion antigo que já usou esse job. Um job por geração
// de companion evita essa ambiguidade — current.Session nunca é
// reaproveitada.
//
// Backstop estrutural: terminateCompanion (agent.go) continua sendo o
// caminho RÁPIDO e deliberado pras transições conhecidas (logoff/logon,
// stop, self-update, uninstall) — o Job Object existe pros caminhos que
// esse código não cobre. Ver finding da 2ª revisão final cross-cutting
// deste plano: sem isso, um companion órfão (serviço morto sem passar por
// nenhum caminho de cleanup) ficava detendo a pipe pra sempre, e o
// companion novo nunca mais conseguia nascer de verdade.
func createCompanionJobObject() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, fmt.Errorf("CreateJobObject falhou: %w", err)
	}
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
		},
	}
	if _, err := windows.SetInformationJobObject(
		job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0, fmt.Errorf("SetInformationJobObject falhou: %w", err)
	}
	return job, nil
}

// launchCompanion lança delirio-agent.exe --companion na sessão sessionID,
// usando o token do usuário logado nela (WTSQueryUserToken + DuplicateTokenEx
// + CreateProcessAsUser — o padrão Session-0-isolation de qualquer serviço
// que precisa de um processo auxiliar na sessão interativa do usuário).
// O processo herda o token do próprio usuário (não SYSTEM, sem elevação) e
// aparece normalmente no Gerenciador de Tarefas.
//
// Devolve também o handle do processo (aberto, não fechado aqui) e o handle
// do Job Object recém-criado pra ele (idem) — o chamador (sessionWatchLoop)
// é quem decide quando fechar ambos, porque precisa do handle do processo
// vivo pra checar liveness depois via isCompanionAlive (ver comentário lá:
// reabrir por PID seria vulnerável a reuso de PID pelo Windows) e do handle
// do job vivo pra matar o companion via terminateCompanion mais tarde.
//
// Não testável em CI — exige contexto SYSTEM real com SeTcbPrivilege e uma
// sessão desktop real. Verificar manualmente numa VM/PC de teste: logar,
// confirmar que o serviço lança o companion e que delirio-agent.exe aparece
// 2x no Gerenciador de Tarefas (serviço + companion), o companion sem
// privilégio elevado.
func launchCompanion(sessionID uint32) (companionPID uint32, companionHandle windows.Handle, companionJob windows.Handle, err error) {
	var userToken windows.Token
	if err := windows.WTSQueryUserToken(sessionID, &userToken); err != nil {
		return 0, 0, 0, fmt.Errorf("WTSQueryUserToken falhou pra sessão %d: %w", sessionID, err)
	}
	defer userToken.Close() //nolint:errcheck

	var primaryToken windows.Token
	if err := windows.DuplicateTokenEx(
		userToken, tokenAccessForCreateProcessAsUser, nil,
		windows.SecurityImpersonation, windows.TokenPrimary, &primaryToken,
	); err != nil {
		return 0, 0, 0, fmt.Errorf("DuplicateTokenEx falhou: %w", err)
	}
	defer primaryToken.Close() //nolint:errcheck

	return spawnCompanionProcess(primaryToken, "", `winsta0\default`, false)
}

// companionCreateFlags: flags do CreateProcessAsUser do companion.
//
// CREATE_SUSPENDED: nasce suspenso pra poder entrar no Job Object ANTES de
// rodar uma única instrução — sem isso haveria uma janela (por menor que
// seja) em que o companion já está executando mas ainda não está sob o
// guarda-chuva de kill-on-close do job.
//
// detached (companion SYSTEM): DETACHED_PROCESS, sem console nenhum. Com
// console (mesmo invisível, CREATE_NO_WINDOW) o Windows manda
// CTRL_LOGOFF_EVENT/CTRL_SHUTDOWN_EVENT a cada logoff e no desligamento, e o
// handler padrão encerra o processo -- visto ao vivo 21/12/2026: o companion
// SYSTEM lançado durante o logoff do reinício morreu antes do 1º quadro do
// "Reiniciando". Serviços não sofrem isso (o SCM troca o handler deles).
func companionCreateFlags(detached bool) uint32 {
	flags := uint32(windows.CREATE_UNICODE_ENVIRONMENT | windows.CREATE_SUSPENDED)
	if detached {
		return flags | windows.DETACHED_PROCESS
	}
	return flags | windows.CREATE_NO_WINDOW
}

// spawnCompanionProcess: parte comum a launchCompanion (token do usuário) e
// launchSystemCompanion (token SYSTEM na sessão do console) -- ambiente do
// token, cmdline "<exe> --companion<extraArgs>", desktop inicial, Job Object
// kill-on-close e CREATE_SUSPENDED (ver comentários abaixo).
func spawnCompanionProcess(primaryToken windows.Token, extraArgs string, desktop string, detached bool) (companionPID uint32, companionHandle windows.Handle, companionJob windows.Handle, err error) {
	// Bloco de ambiente do TOKEN recebido (usuário da sessão em launchCompanion;
	// SYSTEM em launchSystemCompanion) -- não do serviço que lança o
	// processo — sem isso o companion herdaria %APPDATA%/%USERPROFILE% do
	// contexto errado; documentado pela Microsoft como o jeito correto de
	// popular lpEnvironment em CreateProcessAsUser). FEATURE_LIVE_ACCESS não
	// precisa mais ser injetada aqui — o companion lê featureLiveAccess
	// direto do config.json dele (mesmo arquivo que o serviço usa), não do
	// ambiente do processo.
	var envBlock *uint16
	if err := windows.CreateEnvironmentBlock(&envBlock, primaryToken, false); err != nil {
		return 0, 0, 0, fmt.Errorf("CreateEnvironmentBlock falhou: %w", err)
	}
	defer windows.DestroyEnvironmentBlock(envBlock) //nolint:errcheck

	exePath, err := os.Executable()
	if err != nil {
		return 0, 0, 0, fmt.Errorf("os.Executable: %w", err)
	}
	cmdLine := fmt.Sprintf(`"%s" --companion%s`, exePath, extraArgs)
	cmdLineUTF16, err := windows.UTF16PtrFromString(cmdLine)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("UTF16PtrFromString(cmdLine): %w", err)
	}
	desktopUTF16, err := windows.UTF16PtrFromString(desktop)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("UTF16PtrFromString(desktop): %w", err)
	}

	// Job novo pra esta geração do companion (ver doc de
	// createCompanionJobObject pro porquê de não reusar 1 job entre
	// gerações). Criado antes do CreateProcessAsUser pra podermos atribuir
	// o processo a ele ainda suspenso, sem nenhuma janela de execução fora
	// do guarda-chuva de kill-on-close.
	job, err := createCompanionJobObject()
	if err != nil {
		return 0, 0, 0, fmt.Errorf("createCompanionJobObject: %w", err)
	}

	si := windows.StartupInfo{Desktop: desktopUTF16}
	si.Cb = uint32(unsafe.Sizeof(si))
	var pi windows.ProcessInformation

	if err := windows.CreateProcessAsUser(
		primaryToken, nil, cmdLineUTF16, nil, nil, false,
		companionCreateFlags(detached), envBlock, nil, &si, &pi,
	); err != nil {
		_ = windows.CloseHandle(job)
		return 0, 0, 0, fmt.Errorf("CreateProcessAsUser falhou: %w", err)
	}
	defer windows.CloseHandle(pi.Thread) //nolint:errcheck

	// assignToJobAndResume já fecha job (e o processo, via TerminateProcess)
	// internamente se qualquer passo falhar — devolve effectiveJob=0 nesse
	// caso, nada mais pra limpar aqui.
	effectiveJob, err := assignToJobAndResume(job, pi)
	if err != nil {
		return 0, 0, 0, err
	}

	return pi.ProcessId, pi.Process, effectiveJob, nil
}

// assignToJobAndResume atribui o processo recém-criado (ainda suspenso) ao
// Job Object e resume a thread principal. Extraído de launchCompanion só
// pra manter a complexidade ciclomática dela dentro do limite do projeto
// (cyclop, max 10).
//
// Devolve effectiveJob=0 (não job) quando AssignProcessToJobObject falha —
// nesse caso job existe mas está VAZIO (o companion nunca entrou nele), e
// devolver job mesmo assim faria o chamador achar, erroneamente, que tem um
// backstop funcionando. Fecha o handle do job inútil aqui mesmo (não é
// fatal pro companion em si, que segue rodando sem o backstop — só perde a
// garantia de cleanup automático em caminhos de saída não previstos; por
// isso loga ERROR, não devolve erro).
func assignToJobAndResume(job windows.Handle, pi windows.ProcessInformation) (effectiveJob windows.Handle, err error) {
	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		logError(fmt.Sprintf("launchCompanion: AssignProcessToJobObject falhou (companion roda sem o backstop de cleanup): %v", err))
		_ = windows.CloseHandle(job)
		job = 0
	}
	if _, err := windows.ResumeThread(pi.Thread); err != nil {
		// Suspenso pra sempre seria peor que não ter companion nenhum —
		// mata e devolve erro, pro watcher tentar de novo com backoff.
		_ = windows.TerminateProcess(pi.Process, 1)
		_ = windows.CloseHandle(pi.Process)
		if job != 0 {
			_ = windows.CloseHandle(job)
		}
		return 0, fmt.Errorf("ResumeThread falhou: %w", err)
	}
	return job, nil
}

const stillActive = 259 // STILL_ACTIVE — valor de exit code enquanto o processo roda

// isCompanionAlive confere se o processo do handle dado ainda está rodando.
// Recebe o handle aberto por launchCompanion (mantido vivo pelo chamador)
// em vez de reabrir por PID: reabrir por PID é vulnerável a reuso de PID
// pelo Windows (o companion morre, outro processo não relacionado nasce com
// o mesmo PID, e processIsAlive(pid) voltaria "vivo" falso, quebrando a
// auto-cura do watcher silenciosamente).
func isCompanionAlive(handle windows.Handle) bool {
	if handle == 0 {
		return false
	}
	var exitCode uint32
	if err := windows.GetExitCodeProcess(handle, &exitCode); err != nil {
		return false
	}
	return exitCode == stillActive
}

// sessionLockStateFn: indireção testável de sessionLockState.
var sessionLockStateFn = sessionLockState

const (
	wtsSessionInfoEx      = 25 // WTS_INFO_CLASS WTSSessionInfoEx
	wtsSessionStateLock   = 0  // WTS_SESSIONSTATE_LOCK
	wtsSessionStateUnlock = 1  // WTS_SESSIONSTATE_UNLOCK
	wtsInfoExFlagsOffset  = 16 // WTSINFOEXW.Level (4) + padding (4, union alinhado em 8) + SessionId + SessionState
	wtsInfoExMinBytes     = wtsInfoExFlagsOffset + 4
)

// sessionLockState lê se a sessão do Windows está bloqueada (tela de
// bloqueio) via WTSQuerySessionInformation(WTSSessionInfoEx).SessionFlags.
// known=false em erro ou estado desconhecido -- quem chama trata como "não
// mexer". (Win7/2008R2 tinham os flags invertidos; a frota é Win10/11, e o
// companion SYSTEM ainda exige a desktop Winlogon de qualquer forma.)
func sessionLockState(sessionID uint32) (locked, known bool) {
	var buf *byte
	var n uint32
	r, _, _ := procWTSQuerySessionInformationW.Call(0, uintptr(sessionID), wtsSessionInfoEx,
		uintptr(unsafe.Pointer(&buf)), uintptr(unsafe.Pointer(&n)))
	if r == 0 || buf == nil {
		return false, false
	}
	defer procWTSFreeMemory.Call(uintptr(unsafe.Pointer(buf))) //nolint:errcheck
	if n < wtsInfoExMinBytes {
		return false, false
	}
	return parseWTSInfoExLockFlags(unsafe.Slice(buf, n))
}

// parseWTSInfoExLockFlags: Level tem que ser 1; SessionFlags 0 = bloqueada,
// 1 = desbloqueada, outro valor = desconhecido.
func parseWTSInfoExLockFlags(b []byte) (locked, known bool) {
	if len(b) < wtsInfoExMinBytes {
		return false, false
	}
	le := func(o int) uint32 { return uint32(b[o]) | uint32(b[o+1])<<8 | uint32(b[o+2])<<16 | uint32(b[o+3])<<24 }
	if le(0) != 1 {
		return false, false
	}
	switch le(wtsInfoExFlagsOffset) {
	case wtsSessionStateLock:
		return true, true
	case wtsSessionStateUnlock:
		return false, true
	}
	return false, false
}
