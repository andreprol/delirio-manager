package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/gorilla/websocket"
)

const liveSessionFPS = 10

func liveSessionFrameIntervalMs() int {
	return 1000 / liveSessionFPS
}

type liveSessionHandle struct {
	stopCh chan struct{}
	// sessionZero: achado 🟠 do code-reviewer -- gravado AQUI, por sessão,
	// no momento do START (startLiveSession abaixo), e nunca mais
	// reavaliado depois disso. Antes era um flag de PACOTE único
	// (sessionZeroActive), e tanto handleStopLiveSession quanto o próprio
	// runLiveSessionLoop reconsultavam condições que podiam MUDAR entre o
	// start e o stop (a.hasLiveCompanion() reavaliado de novo no stop,
	// companion podendo nascer/morrer no meio) -- isso causava: (1) uma
	// sessão session-zero sendo "parada" pelo caminho errado (pipe pro
	// companion, que nunca a conhecia) se um companion nascesse no meio
	// por outro motivo; (2) duas sessões concorrentes (overlap breve num
	// reconnect) pisando no MESMO flag global, uma desligando enquanto a
	// outra ainda precisava dele ligado. Gravar o modo 1x, junto da
	// entrada do mapa, e nunca reavaliar depois, elimina as duas classes
	// de corrida de uma vez.
	sessionZero bool
	// winlogonOnly: sessão passada do companion do usuário pro SYSTEM no
	// logoff/reinício (livehandoff_windows.go). Input só com a desktop
	// Winlogon ativa -- ver withActiveDesktopIfSessionZero.
	winlogonOnly bool
	// adminControl: sessão passada do companion do usuário pro SYSTEM porque
	// há janela ELEVADA em foco na área de trabalho do usuário logado
	// (livehandoff_windows.go). Diferente de winlogonOnly: a máquina está
	// desbloqueada e logada, e o input SYSTEM é liberado na desktop Default/
	// Winlogon -- ver systemAdminInputAllowed / withActiveDesktopIfSessionZero.
	// Só no modo Normal.
	adminControl bool
}

// markLiveSessionWinlogonOnlyFn: indireção testável.
var markLiveSessionWinlogonOnlyFn = markLiveSessionWinlogonOnly

// markLiveSessionWinlogonOnly marca a sessão como trocada no logoff/reinício.
func markLiveSessionWinlogonOnly(sessionID string) {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	if h, ok := liveSessions[sessionID]; ok {
		h.winlogonOnly = true
	}
}

// isWinlogonOnlySessionFn: indireção testável de isWinlogonOnlySession.
var isWinlogonOnlySessionFn = isWinlogonOnlySession

func isWinlogonOnlySession(sessionID string) bool {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	h, ok := liveSessions[sessionID]
	return ok && h.winlogonOnly
}

// markLiveSessionAdminControlFn: indireção testável.
var markLiveSessionAdminControlFn = markLiveSessionAdminControl

// markLiveSessionAdminControl marca a sessão como trocada pro SYSTEM por
// janela elevada em foco (controle de janela elevada na área de trabalho do
// usuário logado).
func markLiveSessionAdminControl(sessionID string) {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	if h, ok := liveSessions[sessionID]; ok {
		h.adminControl = true
	}
}

// isAdminControlSessionFn: indireção testável de isAdminControlSession.
var isAdminControlSessionFn = isAdminControlSession

func isAdminControlSession(sessionID string) bool {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	h, ok := liveSessions[sessionID]
	return ok && h.adminControl
}

// isLiveSessionActiveFn: indireção testável de isLiveSessionActive.
var isLiveSessionActiveFn = isLiveSessionActive

// isSessionZero reporta se a sessão sessionID foi iniciada em modo
// session-zero (ver startLiveSession) -- usado por
// withActiveDesktopIfSessionZero (sessiondesktop_windows.go) e por
// handleStopLiveSession (commands.go) em vez de reavaliar
// a.hasLiveCompanion() no momento do stop (ver comentário de
// liveSessionHandle.sessionZero acima pro motivo). false também quando a
// sessão já não existe mais no mapa -- comportamento seguro por padrão
// (não reanexa desktop à toa).
func isSessionZero(sessionID string) bool {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	h, exists := liveSessions[sessionID]
	return exists && h.sessionZero
}

var (
	liveSessionsMu sync.Mutex
	liveSessions   = map[string]*liveSessionHandle{}
)

// startLiveSession conecta no WebSocket /live do servidor como companion e
// começa a transmitir frames de tela em loop, até stopLiveSession ser
// chamado ou a conexão cair. Devolve false se sessionID já estava ativo
// (start duplicado ignorado) — o chamador (handleCompanionPipeMessage) usa
// esse retorno, não um pre-check separado, pra decidir Error vs sucesso no
// ACK: um pre-check via isLiveSessionActive teria uma janela de
// check-then-act real (a pipe aceita conexões concorrentes de qualquer
// processo do mesmo usuário, ver pipeSecurityDescriptor) entre o check e
// esta chamada, fazendo o ACK mentir sobre o que de fato aconteceu. Não
// testável em CI de ponta a ponta (exige desktop real + servidor real) —
// verificar manualmente.
// sessionZero: achado do item 1 (acesso remoto sem sessão Windows
// interativa, 14/11/2026) -- true quando quem está chamando é o PRÓPRIO
// SERVIÇO assumindo direto (sem companion, ver handleStartLiveSession em
// commands.go), nunca true quando o companion chama (ele só existe quando
// JÁ há sessão interativa). Gravado no liveSessionHandle desta sessão (ver
// struct acima) -- é essa gravação, não um flag global, que
// selectLiveSessionCapturer/withActiveDesktopIfSessionZero consultam
// depois, pelo sessionID, pro resto da vida da sessão.
func startLiveSession(sessionID, mode, companionToken, serverURL string, sessionZero bool) bool {
	liveSessionsMu.Lock()
	if _, exists := liveSessions[sessionID]; exists {
		liveSessionsMu.Unlock()
		logWarn(fmt.Sprintf("companion: sessão %s já está ativa, ignorando start duplicado", sessionID))
		return false
	}
	handle := &liveSessionHandle{stopCh: make(chan struct{}), sessionZero: sessionZero}
	liveSessions[sessionID] = handle
	delete(liveSessionsEndedByServer, sessionID)
	liveSessionsMu.Unlock()

	wsURL := buildLiveWebSocketURL(serverURL, sessionID, companionToken)

	safeGo("liveSession-"+sessionID, func() {
		runLiveSessionWithReconnect(sessionID, wsURL, mode, handle.stopCh, sessionZero)
		liveSessionLastCloseCode(sessionID) // descarta código que sobrou (desistência/stop)
		// IMPORTANTE (correção de concorrência): só remove do mapa se a
		// entrada ainda for ESTE handle específico, não qualquer coisa que
		// esteja sob esta sessionID no momento. Sem essa checagem de
		// identidade, uma corrida entre stop+start rápidos pra mesma
		// sessionID faria esta goroutine antiga deletar a entrada de uma
		// sessão NOVA (já re-registrada), deixando-a invisível no mapa —
		// stopLiveSession subsequente não encontraria nada pra parar, e o
		// stopCh da sessão nova nunca seria fechado (goroutine leak
		// permanente).
		liveSessionsMu.Lock()
		if liveSessions[sessionID] == handle {
			delete(liveSessions, sessionID)
		}
		liveSessionsMu.Unlock()
	})
	return true
}

func stopLiveSession(sessionID string) {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	if handle, exists := liveSessions[sessionID]; exists {
		close(handle.stopCh)
		delete(liveSessions, sessionID)
	}
}

// liveSessionsEndedByServer: sessões que acabaram neste companion porque o
// servidor as encerrou (close 4001/4002/4004) ou porque a reconexão desistiu
// (o relay já descartou). Fica de fora quem saiu por troca de companion
// (4003) ou stop local: a sessão segue viva em outro lugar. Lido pela
// pergunta "live-session-active" do roteador (livehandoff_windows.go). Com
// liveSessionsMu; entrada mais velha que liveSessionEndedKeep é podada.
var liveSessionsEndedByServer = map[string]time.Time{}

const liveSessionEndedKeep = time.Hour

// markLiveSessionEndedByServer registra o fim da sessão pelo servidor.
func markLiveSessionEndedByServer(sessionID string) {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	now := time.Now()
	for sid, at := range liveSessionsEndedByServer {
		if now.Sub(at) > liveSessionEndedKeep {
			delete(liveSessionsEndedByServer, sid)
		}
	}
	liveSessionsEndedByServer[sessionID] = now
}

// liveSessionStatus: resposta da pergunta "live-session-active". true = a
// sessão roda aqui (mesmo reconectando); false = o servidor a encerrou;
// nil = não roda aqui por outro motivo (troca de companion, stop local,
// nunca esteve) -- nada a concluir.
func liveSessionStatus(sessionID string) *bool {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	if _, ok := liveSessions[sessionID]; ok {
		active := true
		return &active
	}
	if _, ok := liveSessionsEndedByServer[sessionID]; ok {
		active := false
		return &active
	}
	return nil
}

// liveSessionStatusFn: mockável em teste.
var liveSessionStatusFn = liveSessionStatus

// isLiveSessionActive reporta se sessionID já tem um streaming em
// andamento. Consulta pura, sem efeito colateral -- usada pelo guard da
// sessão SYSTEM (companion.go).
func isLiveSessionActive(sessionID string) bool {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	_, exists := liveSessions[sessionID]
	return exists
}

func buildLiveWebSocketURL(serverURL, sessionID, companionToken string) string {
	wsBase := strings.Replace(serverURL, "https://", "wss://", 1)
	wsBase = strings.Replace(wsBase, "http://", "ws://", 1)
	q := url.Values{}
	q.Set("sessionId", sessionID)
	q.Set("role", "companion")
	q.Set("token", companionToken)
	return wsBase + "/live?" + q.Encode()
}

// redactLiveSessionURL troca o valor do parâmetro "token" por "REDACTED"
// pra uso em log — a URL completa carrega o companionToken em texto claro
// na query string, e logError/logWarn persistem em companion.log em disco
// (224 máquinas); nunca logar a URL crua.
func redactLiveSessionURL(wsURL string) string {
	parsed, err := url.Parse(wsURL)
	if err != nil {
		return "<url inválida>"
	}
	q := parsed.Query()
	if q.Get("token") != "" {
		q.Set("token", "REDACTED")
		parsed.RawQuery = q.Encode()
	}
	return parsed.String()
}

// liveSessionWriteTimeout limita quanto tempo uma escrita de frame pode
// bloquear. Sem deadline, uma rede degradada (cabo solto, NAT morto) faz
// WriteMessage bloquear por timeouts de TCP na ordem de minutos — e como o
// select do loop só observa stopCh entre iterações, um write pendente
// impede stopLiveSession de encerrar a sessão prontamente mesmo após o
// canal já ter sido fechado.
const liveSessionWriteTimeout = 2 * time.Second

// sessionInfoMsg é o protocolo de volta pro dashboard (companion → relay →
// dashboard), mandado 1x no início da sessão — mesmo canal de texto já
// usado pelo status de transferência de arquivo (ver
// filetransfer_windows.go, fileTransferStatus). RemoteUser é o username
// REAL da sessão interativa onde o companion roda.
type sessionInfoMsg struct {
	Type       string `json:"type"` // "session-info"
	RemoteUser string `json:"remoteUser"`
}

var (
	advapi32         = syscall.NewLazyDLL("advapi32.dll")
	procGetUserNameW = advapi32.NewProc("GetUserNameW")
)

// maxUserNameChars: UNLEN+1 (256+1), o limite documentado da Win32 API pra
// nome de usuário — buffer fixo, sem retry: generoso o bastante pra nunca
// precisar de 2ª chamada na prática.
const maxUserNameChars = 257

// currentUserNameFn é a indireção testável de currentUserName — mesmo
// padrão de injectMouseMoveFn/startLiveSessionFn no projeto.
var currentUserNameFn = currentUserName

// currentUserName devolve o username real do processo chamador —
// CreateProcessAsUser (session_windows.go) garante que o companion roda SOB
// a sessão interativa do usuário da loja, então "quem sou eu" já é a
// resposta certa, sem precisar de WTSQuerySessionInformation nem de token
// de outro processo.
func currentUserName() (string, error) {
	buf := make([]uint16, maxUserNameChars)
	size := uint32(len(buf))
	ret, _, err := procGetUserNameW.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if ret == 0 {
		return "", fmt.Errorf("GetUserNameW falhou: %w", err)
	}
	// size, depois da chamada, inclui o terminador nulo — size-1 é o
	// tamanho real da string.
	return syscall.UTF16ToString(buf[:size-1]), nil
}

// sendSessionInfo busca o username local e manda o session-info — qualquer
// falha (GetUserNameW, serialização, escrita no WS) só loga, nunca impede
// a sessão de vídeo/input de seguir funcionando (ver comentário no
// chamador, runLiveSessionLoop).
func sendSessionInfo(w frameWriter, sessionID string) {
	username, err := currentUserNameFn()
	if err != nil {
		logWarn(fmt.Sprintf("companion: falha ao obter username local (sessão %s): %v", sessionID, err))
		return
	}
	b, err := json.Marshal(sessionInfoMsg{Type: "session-info", RemoteUser: username})
	if err != nil {
		logWarn(fmt.Sprintf("companion: falha ao serializar session-info (sessão %s): %v", sessionID, err))
		return
	}
	deadline := time.Now().Add(liveSessionWriteTimeout)
	if err := w.WriteMessageWithDeadline(websocket.TextMessage, b, deadline); err != nil {
		logWarn(fmt.Sprintf("companion: falha ao mandar session-info (sessão %s): %v", sessionID, err))
	}
}

// liveSessionDialer: cópia do websocket.DefaultDialer com NetDialContext
// resiliente a DNS local quebrado (ver resilient_dns.go) — achado em
// produção (01/11/2026, KIONE-ESC): "falha ao conectar em wss://...: dial
// tcp: lookup dt-manager...: no such host" era EXATAMENTE este Dial, com o
// DNS do roteador da loja não resolvendo o hostname do servidor mesmo com a
// rede geral da máquina saudável.
var liveSessionDialer = &websocket.Dialer{
	Proxy:            websocket.DefaultDialer.Proxy,
	HandshakeTimeout: websocket.DefaultDialer.HandshakeTimeout,
	NetDialContext:   resilientDialContext,
}

// liveSessionReconnectInitialDelay/liveSessionReconnectMaxDelay/
// liveSessionReconnectMaxAttempts controlam o backoff de reconexão do
// companion quando a sessão cai de forma INESPERADA (erro de rede/escrita),
// nunca quando foi stop explícito (ver runLiveSessionWithReconnect). Teto
// de tentativas existe pro caso em que o SERVIDOR já desistiu da sessão de
// vez (o grace period dele expirou, ver liveSessionRelay.js) — sem isso, o
// companion tentaria reconectar pra sempre contra uma sessão que não existe
// mais. var, não const, só pra testes encurtarem (mesmo padrão já usado por
// blockInputWorkerTimeout/localInputLockFailsafe em input_windows.go).
var (
	liveSessionReconnectInitialDelay = 1 * time.Second
	liveSessionReconnectMaxDelay     = 8 * time.Second
	liveSessionReconnectMaxAttempts  = 6
)

// liveSessionWrongServerDelay/MaxRetries: 4000 com a sessão viva é o
// balanceador do par HA mandando a conexão pra VM que não registrou a sessão
// (ver isTerminalLiveSessionCloseCode). Cada conexão é sorteada de novo, então
// repetir rápido acha a certa; pelo backoff comum o operador olhava uma tela
// vazia por até 31s, e 1 em 128 aberturas desistia. O painel faz o mesmo
// (useLiveSession.js).
var (
	liveSessionWrongServerDelay      = 250 * time.Millisecond
	liveSessionWrongServerMaxRetries = 8
)

// runLiveSessionLoopFn é a indireção testável de runLiveSessionLoop —
// permite testar o loop de reconexão (runLiveSessionWithReconnect) sem
// discar um WebSocket de verdade, mesmo padrão de injectMouseMoveFn
// (input_windows.go).
var runLiveSessionLoopFn = runLiveSessionLoop // bool: true = encerrada pelo servidor, não reconectar

// runLiveSessionWithReconnect chama runLiveSessionLoopFn repetidamente
// enquanto a sessão cair de forma INESPERADA, com backoff exponencial, até
// um teto de tentativas ou até stopCh fechar (stop explícito — nunca tenta
// de novo nesse caso, só nesse). Espelha o grace period que o servidor dá
// antes de matar a sessão de vez (liveSessionRelay.js, achado real
// 13/11/2026): sem isso dos dois lados, uma queda de rede breve (Wi-Fi da
// loja, blip de NAT) sempre exigia fechar e reabrir a janela manualmente no
// dashboard, mesmo a conexão voltando sozinha segundos depois — o servidor
// já apagava a sessão na hora, e o companion nunca tentava de novo.
//
// Cada chamada a runLiveSessionLoopFn redisca do zero (novo capturer de
// tela, novo session-info) — mesmo fluxo de uma conexão nova, só repetido.
// stopCh é checado ANTES e DEPOIS do delay de backoff: antes, pra nunca
// reconectar depois de um stop explícito que chegou enquanto a última
// tentativa ainda rodava; depois, pra um stop chegar durante a espera não
// disparar mais uma tentativa inútil.
func runLiveSessionWithReconnect(sessionID, wsURL, mode string, stopCh <-chan struct{}, sessionZero bool) {
	delay := liveSessionReconnectInitialDelay
	retries, wrongServer := 0, 0
	for {
		terminal := runLiveSessionLoopFn(sessionID, wsURL, mode, stopCh, sessionZero)
		code := liveSessionLastCloseCode(sessionID)
		if terminal {
			// terminal só pelo leitor (close do servidor): 4003 é troca de
			// companion -- a sessão continua viva no outro.
			if code != liveCloseStale {
				markLiveSessionEndedByServer(sessionID)
			}
			// Servidor disse que a sessão acabou/não existe (4000-4004):
			// reconectar só criaria sessão zumbi disputando a tela com a
			// sessão de verdade (visto ao vivo 21/12/2026: 3 capturas
			// simultâneas numa abertura só).
			logInfo(fmt.Sprintf("companion: sessão %s encerrada pelo servidor, sem reconectar", sessionID))
			return
		}

		if code != liveCloseNotFound {
			wrongServer = 0
		} else if wrongServer < liveSessionWrongServerMaxRetries {
			wrongServer++
			if !waitOrStop(stopCh, liveSessionWrongServerDelay) {
				return
			}
			continue
		}

		if stopRequested(stopCh) {
			return // stop explícito -- nunca tenta de novo
		}

		if retries >= liveSessionReconnectMaxAttempts {
			markLiveSessionEndedByServer(sessionID) // este companion desistiu da sessão
			logWarn(fmt.Sprintf("companion: sessão %s não reconectou após %d tentativa(s), desistindo", sessionID, retries))
			return
		}
		retries++

		logWarn(fmt.Sprintf("companion: sessão %s caiu inesperadamente, tentando reconectar em %s (tentativa %d/%d)", sessionID, delay, retries, liveSessionReconnectMaxAttempts))

		if !waitOrStop(stopCh, delay) {
			return
		}

		delay = min(delay*2, liveSessionReconnectMaxDelay)
	}
}

func stopRequested(stopCh <-chan struct{}) bool {
	select {
	case <-stopCh:
		return true
	default:
		return false
	}
}

// waitOrStop espera d; false se o stop chegou antes.
func waitOrStop(stopCh <-chan struct{}, d time.Duration) bool {
	select {
	case <-stopCh:
		return false
	case <-time.After(d):
		return true
	}
}

// selectLiveSessionCapturerFn: indireção testável de selectLiveSessionCapturer
// -- extraída de dentro de runLiveSessionLoop (que não é testável em CI,
// precisa de WebSocket/desktop reais) só pra esta decisão específica (qual
// capturer usar) poder ser testada isolada, sem discar nada.
var selectLiveSessionCapturerFn = selectLiveSessionCapturer

// selectLiveSessionCapturer escolhe o capturer certo pra sessão: sessionZero
// usa newSessionZeroCapturerFn (DXGI com fallback automático pro GDI já
// validado, ver screencapture_sessionzero_windows.go) -- até 17/11/2026
// usava SEMPRE GDI de propósito (DXGI contra secure desktop não era
// documentado/testado); confirmado ao vivo que GDI captura sem erro mas com
// pixels pretos na desktop "Winlogon" (Windows 11), hipótese de composição
// via DWM -- DXGI tentado como experimento, com o MESMO fallback automático
// que o capturer normal já usa, nunca regredindo pro que já funcionava.
// Fora do modo session-zero, comportamento idêntico a antes desta feature
// existir.
func selectLiveSessionCapturer(sessionZero bool) (capturer screenCapturer, backend string) {
	if sessionZero {
		return newSessionZeroCapturerFn()
	}
	return newScreenCapturerFn()
}

// isTerminalLiveSessionCloseCode: códigos do relay (server/services/
// liveSessionRelay.js, CLOSE_CODES) que dizem "não adianta reconectar":
// 4001 token inválido, 4002 role inválido, 4003 substituído por conexão
// mais nova, 4004 sessão encerrada. 4000 ("sessão inexistente") NÃO é
// terminal: o relay guarda sessões na memória de cada VM e o balanceador
// HA não é sticky -- o Dial pode cair na VM que não tem a sessão, e outra
// tentativa pode acertar a certa. 4005 só vai pro dashboard. Qualquer
// outra queda (rede, 1006) continua reconectando.
func isTerminalLiveSessionCloseCode(code int) bool {
	return code >= 4001 && code <= 4004
}

// liveCloseStale: 4003 (STALE_CONNECTION) -- outra conexão (o outro
// companion, numa troca) assumiu a sessão.
const liveCloseStale = 4003

// liveCloseNotFound: 4000 (SESSION_NOT_FOUND).
const liveCloseNotFound = 4000

// liveSessionCloseCodes: último código de close do servidor por sessão
// (liveSessionsMu), lido quando o loop termina como terminal.
var liveSessionCloseCodes = map[string]int{}

func recordLiveSessionCloseCode(sessionID string, code int) {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	if code == 0 {
		delete(liveSessionCloseCodes, sessionID)
		return
	}
	liveSessionCloseCodes[sessionID] = code
}

// liveSessionLastCloseCode devolve e esquece o último código da sessão.
func liveSessionLastCloseCode(sessionID string) int {
	liveSessionsMu.Lock()
	defer liveSessionsMu.Unlock()
	code := liveSessionCloseCodes[sessionID]
	delete(liveSessionCloseCodes, sessionID)
	return code
}

// liveSessionReaderGrace: depois de uma falha de escrita, quanto esperar a
// goroutine leitora entregar o código de fechamento do servidor.
const liveSessionReaderGrace = 500 * time.Millisecond

// runLiveSessionLoop devolve terminal=true quando o servidor fechou a
// conexão com um código terminal (isTerminalLiveSessionCloseCode) -- o
// chamador não reconecta nesse caso.
func runLiveSessionLoop(sessionID, wsURL, mode string, stopCh <-chan struct{}, sessionZero bool) (terminal bool) {
	conn, _, err := liveSessionDialer.Dial(wsURL, nil)
	if err != nil {
		logError(fmt.Sprintf("companion: falha ao conectar em %s: %v", redactLiveSessionURL(wsURL), err))
		return false
	}

	// sessionZero já foi gravado em liveSessions[sessionID].sessionZero por
	// startLiveSession, ANTES desta goroutine nascer -- isSessionZero
	// (consultada por applyMouseMove/applyMouseButton/applyKeyboardInput
	// via withActiveDesktopIfSessionZero) já enxerga isso desde já, nenhum
	// flag adicional pra ligar/desligar aqui. Só o log de diagnóstico
	// (qual desktop está ativa no início) é específico deste ponto.
	logInfo(fmt.Sprintf("companion: sessão %s conectada ao servidor", sessionID))
	if sessionZero {
		if name, nameErr := activeDesktopName(); nameErr == nil {
			logInfo(fmt.Sprintf("companion: sessão %s em modo session-zero, desktop ativa no início: %q", sessionID, name))
		}
	}
	// readerDone + a ordem dos 3 defers abaixo garantem que, quando esta
	// função retornar, a goroutine leitora já tenha terminado de VERDADE
	// antes do lock de input local ser liberado — achado 🟠 do
	// code-reviewer: sem essa sincronização, defer conn.Close() e defer
	// releaseLocalInputLockForSession(sessionID) corriam em paralelo com a
	// goroutine leitora, e uma mensagem "lock-local-input" já em trânsito
	// podia ser processada (travando de novo) DEPOIS do release rodar —
	// sem mais ninguém pra liberar de novo, só o failsafe de 10min
	// (input_windows.go) resolveria. Defers executam em LIFO (registrado
	// por último roda primeiro), então a ordem de REGISTRO abaixo —
	// release, wait, close — produz a ordem de EXECUÇÃO que queremos:
	// 1) conn.Close() (destrava qualquer ReadMessage bloqueado), depois
	// 2) readerDone.Wait() (espera a goroutine leitora sair do loop de
	// vez, inclusive terminar de processar qualquer mensagem que já tinha
	// lido antes do close), só então 3) releaseLocalInputLockForSession —
	// nenhuma chamada a handleLiveSessionInput desta sessão pode mais
	// acontecer depois disso.
	var readerDone sync.WaitGroup
	readerDone.Add(1)
	defer releaseLocalInputLockForSession(sessionID)
	defer readerDone.Wait()
	defer conn.Close()
	// Desliga a webcam (se ligada) ANTES de fechar a conexão — registrado por
	// último, roda primeiro (LIFO), então o status "off" ainda alcança o
	// painel e a câmera é liberada quando a sessão cai.
	defer stopWebcamForSession(sessionID)

	// writer embrulha conn num safeConn (wsconn_windows.go) — a partir da
	// transferência de arquivo, DUAS goroutines escrevem na mesma conexão:
	// esta função (frames de vídeo, no loop do ticker abaixo) e a goroutine
	// de download disparada por applyFileTransfer (progresso/done/erro),
	// via readLiveSessionInput → handleLiveSessionInput →
	// dispatchLiveSessionInput. gorilla/websocket não permite 2 escritores
	// concorrentes na mesma conexão — daí o wrapper, usado nos dois pontos
	// abaixo (sendLiveSessionFrame e readLiveSessionInput) em vez do conn
	// crú.
	writer := newSafeConn(conn)

	// Manda o username real da sessão interativa 1x, logo no início —
	// achado real em produção (12/11/2026): o dashboard usava um fallback
	// literal ("Loja") pro destino default de transferência de arquivo, que
	// quase nunca batia com o usuário de verdade logado em cada loja. Fire-
	// and-forget (mesmo padrão de sendFileTransferStatus): falha aqui só
	// loga, nunca impede a sessão de vídeo/input de funcionar.
	sendSessionInfo(writer, sessionID)

	// Normal mode: lê mensagens de input numa goroutine separada e injeta
	// via SendInput. Shadow: o servidor nunca repassa input pra cá, mas o
	// companion não assume isso — só processa se algo chegar. safeGo (não
	// `go` puro) porque handleLiveSessionInput vai processar dado vindo
	// direto da rede (Task 12/SendInput) — panic ali não pode derrubar o
	// processo do agent inteiro.
	reader := &liveSessionReader{exit: make(chan struct{})}
	safeGo("liveSession-reader-"+sessionID, func() {
		defer readerDone.Done()
		defer close(reader.exit)
		reader.code.Store(int32(readLiveSessionInput(conn, mode, sessionID, writer)))
	})

	return runLiveSessionFrames(sessionID, writer, stopCh, reader, sessionZero)
}

// liveSessionReader: fim da goroutine leitora. exit fecha quando ela sai
// (close do servidor, erro de rede, ou panic recuperado por safeGo num
// handler de input -- nesse caso code=0 e a sessão reconecta inteira, em
// vez de seguir só com vídeo e input morto); code é gravado antes disso,
// então ler depois de <-exit é seguro.
type liveSessionReader struct {
	exit chan struct{}
	code atomic.Int32
}

// terminal: a leitora saiu por um close terminal do servidor?
func (r *liveSessionReader) terminal(sessionID string) bool {
	code := int(r.code.Load())
	recordLiveSessionCloseCode(sessionID, code)
	if isTerminalLiveSessionCloseCode(code) {
		logInfo(fmt.Sprintf("companion: servidor fechou a sessão %s com código %d", sessionID, code))
		return true
	}
	if code != 0 {
		logInfo(fmt.Sprintf("companion: servidor fechou a sessão %s com código %d (não terminal, reconecta)", sessionID, code))
	}
	return false
}

// terminalAfterWriteFailure: escrita falhou -- espera um pouco a leitora
// entregar o código de fechamento do servidor, se houver.
func (r *liveSessionReader) terminalAfterWriteFailure(sessionID string) bool {
	select {
	case <-r.exit:
		return r.terminal(sessionID)
	case <-time.After(liveSessionReaderGrace):
		return false
	}
}

// runLiveSessionFrames: loop de frames da sessão. A captura é uma só pro
// processo inteiro (livecapture_windows.go); a sessão entra nela no 1o tick,
// não logo após o Dial: o relay aceita o upgrade e só DEPOIS fecha com 4000
// quando a sessão não existe -- nesse intervalo a leitora já recebeu o close
// e nenhuma captura chega a nascer.
func runLiveSessionFrames(sessionID string, writer frameWriter, stopCh <-chan struct{}, reader *liveSessionReader, sessionZero bool) bool {
	var view liveSessionView
	defer view.close()

	ticker := time.NewTicker(time.Duration(liveSessionFrameIntervalMs()) * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-stopCh:
			return false
		case <-reader.exit:
			return reader.terminal(sessionID)
		case <-ticker.C:
			// select escolhe ao acaso quando exit e ticker ficam prontos
			// juntos: confere de novo antes de entrar na captura.
			if stopRequested(reader.exit) {
				return reader.terminal(sessionID)
			}
			if !view.sendNext(writer, sessionID, sessionZero) {
				return reader.terminalAfterWriteFailure(sessionID)
			}
		}
	}
}

// recreatableCapturer: capturer que pode precisar ser recriado do zero no
// meio da sessão (hoje os de session-zero: a desktop ativa mudou, ex.:
// login Winlogon -> Default, ou a captura falha seguidamente). Sem recriar,
// o dashboard congelava no último frame.
type recreatableCapturer interface {
	NeedsRecreate() bool
	// DesktopSwitched: o motivo é a troca de desktop, que não é falha e por
	// isso não espera o backoff.
	DesktopSwitched() bool
}

// capturerRecreateBackoff limita recriações seguidas sem nenhum frame bom
// entre elas (ex.: DXGI cria mas nunca entrega frame): a 1ª é imediata, as
// seguintes esperam 2s, 4s... até o teto, e só a 1ª de cada sequência vai pro
// log. Um quadro bom zera (reset).
type capturerRecreateBackoff struct {
	streak     int
	last, next time.Time
}

const (
	capturerRecreateBaseDelay = 2 * time.Second
	capturerRecreateMaxDelay  = 60 * time.Second
	// Session-zero: na tela de login só o DXGI enxerga, então insistir vale
	// mais. Na sessão do usuário o GDI volta sozinho, e recriar o monitor
	// virtual (IDD) mexe na tela dele: fica no teto maior.
	capturerRecreateMaxDelaySessionZero = 10 * time.Second
)

func (b *capturerRecreateBackoff) ready(now time.Time) bool { return !now.Before(b.next) }

func (b *capturerRecreateBackoff) recreated(now time.Time, sessionZero bool) {
	limit := capturerRecreateMaxDelay
	if sessionZero {
		limit = capturerRecreateMaxDelaySessionZero
	}
	b.streak++
	delay := capturerRecreateBaseDelay << (b.streak - 1)
	if b.streak > 6 || delay > limit {
		delay = limit
	}
	b.last, b.next = now, now.Add(delay)
}

// allows diz se c deve ser recriado agora.
func (b *capturerRecreateBackoff) allows(now time.Time, c screenCapturer, unhealthy bool) bool {
	r, ok := c.(recreatableCapturer)
	if ok && now.Sub(b.last) >= capturerRecreateBaseDelay && r.DesktopSwitched() {
		return true
	}
	return b.ready(now) && (unhealthy || (ok && r.NeedsRecreate()))
}

func (b *capturerRecreateBackoff) reset() { *b = capturerRecreateBackoff{} }

// ensureLiveSessionCapturer cria o capturer na primeira chamada (c == nil) e
// o recria quando ele pede (recreatableCapturer) ou quando a imagem não presta
// (unhealthy, ver captureHealth), respeitando o backoff. Fora disso devolve c
// sem mudança.
func ensureLiveSessionCapturer(c screenCapturer, sessionZero, unhealthy bool, b *capturerRecreateBackoff) screenCapturer {
	if c != nil {
		if !b.allows(time.Now(), c, unhealthy) {
			return c
		}
		if b.streak == 0 {
			logInfo(fmt.Sprintf("companion: desktop ativa mudou, imagem preta ou captura falhando (sem imagem=%v) -- recriando captura", unhealthy))
		}
		b.recreated(time.Now(), sessionZero)
		c.Close()
	}
	c, backend := selectLiveSessionCapturerFn(sessionZero)
	if b.streak <= 1 {
		captureBackendLog.log(time.Now(), backend)
	}
	return c
}

// captureBackendLog: o print avulso cria uma captura a cada 4s; sem limite,
// esta linha giraria o log. Troca de backend sai sempre.
var captureBackendLog = backendLogger{limiter: warnLimiter{every: time.Minute}}

type backendLogger struct {
	mu      sync.Mutex
	last    string
	limiter warnLimiter
}

func (l *backendLogger) log(now time.Time, backend string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if allowed := l.limiter.allow(now); !allowed && backend == l.last {
		return false
	}
	l.last = backend
	logInfo(fmt.Sprintf("companion: usando backend de captura %s", backend))
	return true
}

// messageReader é o subconjunto de *websocket.Conn que readLiveSessionInput
// precisa — extraído (mesmo padrão de frameWriter/sendLiveSessionFrame
// neste arquivo) pra permitir testar o throttle de log de 1x-por-conexão
// com um fake de N mensagens, sem WebSocket real.
type messageReader interface {
	ReadMessage() (messageType int, p []byte, err error)
}

// readLiveSessionInput lê mensagens da conexão até ela cair (erro de rede
// ou conn.Close() chamado pelo defer de runLiveSessionLoop ao encerrar).
// mode é repassado pra handleLiveSessionInput como defesa em profundidade:
// o companion só injeta input se, pelo seu próprio conhecimento local do
// mode desta sessão, ele for "normal" — não confia só na garantia do
// servidor (liveSessionRelay.routeMessage) de nunca repassar input numa
// sessão Shadow. w é a mesma conexão (embrulhada em safeConn por
// runLiveSessionLoop) repassada até handleLiveSessionInput/
// dispatchLiveSessionInput só pra alimentar applyFileTransferFn — o case
// "file-transfer" precisa escrever progresso de volta na conexão.
//
// Devolve o código de fechamento do WebSocket quando a conexão terminou com
// um close frame (ex.: 4000 do relay), 0 em qualquer outro erro.
func readLiveSessionInput(conn messageReader, mode string, sessionID string, w frameWriter) int {
	if mode != liveSessionNormalMode {
		// mode é fixo pra vida inteira da conexão — se for != normal, vai
		// recusar TODA mensagem até a conexão cair. Loga 1x aqui, não a
		// cada mensagem dentro do loop (handleLiveSessionInput também
		// recusa, em silêncio, por já ter sido logado aqui).
		logError(fmt.Sprintf("companion: sessão não-normal (mode=%q) — input desabilitado nesta conexão", mode))
	}
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			var ce *websocket.CloseError
			if errors.As(err, &ce) {
				return ce.Code
			}
			return 0
		}
		handleLiveSessionInput(data, mode, sessionID, w)
	}
}

// frameWriter é o subconjunto de *safeConn que sendLiveSessionFrame
// precisa — extraído pra permitir testar a lógica de contagem de falhas/
// throttle de log/recuperação (a parte rica desta função) com um fake, sem
// discar um WebSocket real. 1 método só (não SetWriteDeadline+WriteMessage
// separados) — ver comentário de safeConn.WriteMessageWithDeadline
// (wsconn_windows.go) pro bug real que a junção dos dois corrige.
type frameWriter interface {
	WriteMessageWithDeadline(messageType int, data []byte, deadline time.Time) error
}

// sendLiveSessionFrame envia um frame já capturado. Retorna false quando o
// loop de runLiveSessionLoop deve encerrar a sessão (falha de escrita —
// conexão provavelmente morta); falha de captura é só pulada (true), já
// que é tipicamente transitória — inclusive cobre DXGI recriando o
// duplicator depois de resolução mudar (ver recreateDuplicator em
// screencapture_dxgi_windows.go): essa falha passa por aqui igual qualquer
// outra, sem precisar de tratamento especial nesta função.
func sendLiveSessionFrame(conn frameWriter, sessionID string, frame []byte, err error, captureFailures *int) bool {
	if err != nil {
		*captureFailures++
		// Loga só a 1ª falha consecutiva — evita inundar companion.log a
		// 10Hz se a captura começar a falhar de forma persistente (ex.:
		// permissão revogada).
		if *captureFailures == 1 {
			logWarn(fmt.Sprintf("companion: falha ao capturar frame (sessão %s): %v", sessionID, err))
		}
		return true
	}
	if *captureFailures > 0 {
		logInfo(fmt.Sprintf("companion: captura de frame recuperada após %d falha(s) consecutiva(s) (sessão %s)", *captureFailures, sessionID))
		*captureFailures = 0
	}
	deadline := time.Now().Add(liveSessionWriteTimeout)
	if err := conn.WriteMessageWithDeadline(websocket.BinaryMessage, frame, deadline); err != nil {
		logWarn(fmt.Sprintf("companion: falha ao enviar frame, encerrando sessão %s: %v", sessionID, err))
		return false
	}
	return true
}

// handleLiveSessionInput está implementado em input_windows.go (Task 12 —
// injeção via SendInput, só mode Normal).
