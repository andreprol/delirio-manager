package main

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestLiveSessionFrameIntervalMs(t *testing.T) {
	// ~10fps conforme spec (sessão ao vivo fluida) = 100ms entre frames
	if ms := liveSessionFrameIntervalMs(); ms != 100 {
		t.Errorf("liveSessionFrameIntervalMs() = %d, want 100", ms)
	}
}

func TestBuildLiveWebSocketURL(t *testing.T) {
	cases := []struct {
		name       string
		serverURL  string
		wantPrefix string
	}{
		{"https vira wss", "https://dt.example.com", "wss://dt.example.com/live?"},
		{"http vira ws", "http://dt.example.com", "ws://dt.example.com/live?"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := buildLiveWebSocketURL(c.serverURL, "s1", "tok-abc")
			if !strings.HasPrefix(got, c.wantPrefix) {
				t.Errorf("buildLiveWebSocketURL(%q, ...) = %q, want prefixo %q", c.serverURL, got, c.wantPrefix)
			}
			parsed, err := url.Parse(got)
			if err != nil {
				t.Fatalf("URL gerada inválida: %v", err)
			}
			q := parsed.Query()
			if q.Get("sessionId") != "s1" {
				t.Errorf("sessionId = %q, want s1", q.Get("sessionId"))
			}
			if q.Get("role") != "companion" {
				t.Errorf("role = %q, want companion", q.Get("role"))
			}
			if q.Get("token") != "tok-abc" {
				t.Errorf("token = %q, want tok-abc", q.Get("token"))
			}
		})
	}
}

func TestRedactLiveSessionURL(t *testing.T) {
	wsURL := buildLiveWebSocketURL("https://dt.example.com", "s1", "segredo-nao-pode-aparecer")
	redacted := redactLiveSessionURL(wsURL)

	if strings.Contains(redacted, "segredo-nao-pode-aparecer") {
		t.Errorf("redactLiveSessionURL não mascarou o token: %q", redacted)
	}
	if !strings.Contains(redacted, "token=REDACTED") {
		t.Errorf("redactLiveSessionURL = %q, esperava token=REDACTED", redacted)
	}
	if !strings.Contains(redacted, "sessionId=s1") {
		t.Errorf("redactLiveSessionURL não deveria mascarar campos além de token: %q", redacted)
	}

	if got := redactLiveSessionURL("://url-invalida-de-proposito"); got != "<url inválida>" {
		t.Errorf("redactLiveSessionURL(url inválida) = %q, want <url inválida>", got)
	}
}

// TestIsLiveSessionActive manipula liveSessions direto (sob o mesmo mutex
// de produção) pra testar a leitura sem depender de startLiveSession real
// (que discaria um WebSocket de verdade). Limpa o estado global ao final
// pra não vazar pra outros testes deste pacote.
func TestIsLiveSessionActive(t *testing.T) {
	const sid = "s-test-isactive"
	liveSessionsMu.Lock()
	delete(liveSessions, sid) // garante estado limpo antes de começar
	liveSessionsMu.Unlock()
	defer func() {
		liveSessionsMu.Lock()
		delete(liveSessions, sid)
		liveSessionsMu.Unlock()
	}()

	if isLiveSessionActive(sid) {
		t.Fatal("esperava false antes de qualquer sessão registrada")
	}

	liveSessionsMu.Lock()
	liveSessions[sid] = &liveSessionHandle{stopCh: make(chan struct{})}
	liveSessionsMu.Unlock()

	if !isLiveSessionActive(sid) {
		t.Fatal("esperava true com sessão registrada")
	}
}

// fakeFrameWriter implementa frameWriter sem WebSocket real — permite
// testar a lógica de contagem de falhas/throttle de log/recuperação de
// sendLiveSessionFrame (a parte com estado desta função) isoladamente.
//
// mu: achado 🟡 do code-reviewer (14/11/2026) -- testes de função que roda
// numa goroutine própria via safeGo (ex: TestApplyBrowseRemoteFolderSuccess,
// folderpicker_windows_test.go) fazem polling de writes/lastData enquanto
// a goroutine escreve neles -- data race real sob `go test -race` sem
// proteção (diferente dos usos SÍNCRONOS deste helper no resto do
// pacote, que nunca correm risco porque não há concorrência ali). Writes
// via write()/snapshot() abaixo, nunca campo cru direto, pra cobrir os 2
// lados.
type fakeFrameWriter struct {
	mu       sync.Mutex
	writeErr error
	writes   int
	lastData []byte
}

func (f *fakeFrameWriter) WriteMessageWithDeadline(messageType int, data []byte, deadline time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.writes++
	f.lastData = data
	return f.writeErr
}

// snapshot devolve uma cópia consistente de writes/lastData -- único jeito
// seguro de ler esses campos quando WriteMessageWithDeadline pode estar
// rodando numa goroutine concorrente (ver comentário do struct acima).
func (f *fakeFrameWriter) snapshot() (int, []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.writes, f.lastData
}

// fakeMessageReader implementa messageReader sem WebSocket real — devolve
// cada mensagem de `messages` em sequência e, depois da última, um erro
// (simula a conexão caindo, igual readLiveSessionInput espera pra sair do
// loop).
type fakeMessageReader struct {
	messages [][]byte
	i        int
}

func (r *fakeMessageReader) ReadMessage() (int, []byte, error) {
	if r.i >= len(r.messages) {
		return 0, nil, fmt.Errorf("fakeMessageReader: sem mais mensagens")
	}
	msg := r.messages[r.i]
	r.i++
	return 0, msg, nil
}

// TestReadLiveSessionInputNonNormalModeConsumesAllMessages confirma que,
// em mode != normal, readLiveSessionInput ainda consome TODAS as mensagens
// até a conexão cair (o loop não trava/sai antes do tempo) e nenhuma delas
// chega a injectMouseMoveFn/injectMouseButtonFn — defesa em profundidade
// (ver handleLiveSessionInput) continua valendo mensagem a mensagem, não
// só na primeira. Não assere a contagem exata de logError (exigiria tornar
// logError mockável globalmente, mudança maior demais pra justificar só
// por este teste) — cobre o comportamento observável do loop/dispatch.
func TestReadLiveSessionInputNonNormalModeConsumesAllMessages(t *testing.T) {
	originalMove, originalButton := injectMouseMoveFn, injectMouseButtonFn
	defer func() { injectMouseMoveFn, injectMouseButtonFn = originalMove, originalButton }()

	calls := 0
	injectMouseMoveFn = func(x, y int32) error { calls++; return nil }
	injectMouseButtonFn = func(button string, down bool) error { calls++; return nil }

	reader := &fakeMessageReader{messages: [][]byte{
		[]byte(`{"type":"mousemove","x":1,"y":1}`),
		[]byte(`{"type":"mousedown","button":"left"}`),
		[]byte(`{"type":"mousemove","x":2,"y":2}`),
	}}
	readLiveSessionInput(reader, "shadow", "s1", nil)

	if reader.i != len(reader.messages) {
		t.Errorf("mensagens consumidas = %d, want %d (loop deveria ler todas antes de sair por erro)", reader.i, len(reader.messages))
	}
	if calls != 0 {
		t.Errorf("injectMouseMoveFn/injectMouseButtonFn chamadas %d vez(es) em mode shadow, want 0", calls)
	}
}

// TestSelectLiveSessionCapturer: sessionZero=true usa newSessionZeroCapturerFn
// (DXGI com fallback pro GDI, ver screencapture_sessionzero_windows.go),
// nunca newScreenCapturerFn (seletor da sessão NORMAL, GDI/DXGI pra sessão
// interativa comum) -- e sessionZero=false continua usando newScreenCapturerFn,
// comportamento idêntico a antes desta feature existir.
func TestSelectLiveSessionCapturer(t *testing.T) {
	originalNewScreenCapturer := newScreenCapturerFn
	originalNewSessionZeroCapturer := newSessionZeroCapturerFn
	t.Cleanup(func() {
		newScreenCapturerFn = originalNewScreenCapturer
		newSessionZeroCapturerFn = originalNewSessionZeroCapturer
	})
	var newScreenCapturerCalled, newSessionZeroCapturerCalled bool
	newScreenCapturerFn = func() (screenCapturer, string) {
		newScreenCapturerCalled = true
		return gdiScreenCapturer{}, "gdi"
	}
	newSessionZeroCapturerFn = func() (screenCapturer, string) {
		newSessionZeroCapturerCalled = true
		return sessionZeroScreenCapturer{}, "session-zero-gdi"
	}

	t.Run("sessionZero=true usa newSessionZeroCapturerFn, não newScreenCapturerFn", func(t *testing.T) {
		newScreenCapturerCalled, newSessionZeroCapturerCalled = false, false
		capturer, backend := selectLiveSessionCapturer(true)
		if _, ok := capturer.(sessionZeroScreenCapturer); !ok {
			t.Errorf("capturer = %T, want sessionZeroScreenCapturer", capturer)
		}
		if backend != "session-zero-gdi" {
			t.Errorf("backend = %q, want session-zero-gdi", backend)
		}
		if !newSessionZeroCapturerCalled {
			t.Error("newSessionZeroCapturerFn deveria ter sido chamado em modo session-zero")
		}
		if newScreenCapturerCalled {
			t.Error("newScreenCapturerFn não deveria ter sido chamado em modo session-zero")
		}
	})

	t.Run("sessionZero=false usa newScreenCapturerFn, comportamento de sempre", func(t *testing.T) {
		newScreenCapturerCalled = false
		capturer, backend := selectLiveSessionCapturer(false)
		if _, ok := capturer.(gdiScreenCapturer); !ok {
			t.Errorf("capturer = %T, want gdiScreenCapturer (via newScreenCapturerFn mockado)", capturer)
		}
		if backend != "gdi" {
			t.Errorf("backend = %q, want gdi", backend)
		}
		if !newScreenCapturerCalled {
			t.Error("newScreenCapturerFn deveria ter sido chamado fora do modo session-zero")
		}
	})
}

// TestRunLiveSessionWithReconnect cobre o loop de reconexão (achado real
// 13/11/2026: sem ele, qualquer queda inesperada da sessão exigia fechar e
// reabrir a janela manualmente no dashboard, mesmo a rede voltando sozinha
// segundos depois). Encurta os parâmetros de backoff pra rodar rápido
// (mesmo padrão de blockInputWorkerTimeout/localInputLockFailsafe em
// input_windows.go — var, não const, só por isso).
func TestRunLiveSessionWithReconnect(t *testing.T) {
	originalFn := runLiveSessionLoopFn
	originalInitial, originalMax, originalAttempts := liveSessionReconnectInitialDelay, liveSessionReconnectMaxDelay, liveSessionReconnectMaxAttempts
	defer func() {
		runLiveSessionLoopFn = originalFn
		liveSessionReconnectInitialDelay, liveSessionReconnectMaxDelay, liveSessionReconnectMaxAttempts = originalInitial, originalMax, originalAttempts
	}()
	liveSessionReconnectInitialDelay = 1 * time.Millisecond
	liveSessionReconnectMaxDelay = 4 * time.Millisecond
	liveSessionReconnectMaxAttempts = 3

	t.Run("stop explícito (stopCh já fechado quando o loop retorna) nunca tenta de novo", func(t *testing.T) {
		calls := 0
		stopCh := make(chan struct{})
		runLiveSessionLoopFn = func(sessionID, wsURL, mode string, stop <-chan struct{}, sessionZero bool) bool {
			calls++
			close(stopCh) // simula stopLiveSession tendo sido chamado DURANTE esta "conexão"
			return false
		}
		runLiveSessionWithReconnect("s1", "ws://x", "normal", stopCh, false)
		if calls != 1 {
			t.Errorf("calls = %d, want 1 (stop explícito não deveria reconectar)", calls)
		}
	})

	t.Run("queda inesperada reconecta e eventualmente se recupera", func(t *testing.T) {
		calls := 0
		stopCh := make(chan struct{})
		runLiveSessionLoopFn = func(sessionID, wsURL, mode string, stop <-chan struct{}, sessionZero bool) bool {
			calls++
			if calls >= 3 {
				close(stopCh) // "conexão estabilizou" -- simula um stop real chegando depois
			}
			// calls 1 e 2: retorna sem fechar stopCh -- simula queda inesperada
			return false
		}
		runLiveSessionWithReconnect("s1", "ws://x", "normal", stopCh, false)
		if calls != 3 {
			t.Errorf("calls = %d, want 3 (2 quedas inesperadas + reconexão que se estabiliza)", calls)
		}
	})

	t.Run("desiste após o teto de tentativas sem fechar stopCh (sessão deve ter sido abandonada pelo servidor)", func(t *testing.T) {
		calls := 0
		stopCh := make(chan struct{})
		defer close(stopCh) // limpeza -- não deveria ser necessário pro teste passar, só evita vazar o canal
		runLiveSessionLoopFn = func(sessionID, wsURL, mode string, stop <-chan struct{}, sessionZero bool) bool {
			calls++ // nunca fecha stopCh -- toda tentativa "cai" de novo
			return false
		}
		runLiveSessionWithReconnect("s1", "ws://x", "normal", stopCh, false)
		wantCalls := 1 + liveSessionReconnectMaxAttempts // 1ª tentativa + N retries
		if calls != wantCalls {
			t.Errorf("calls = %d, want %d (1ª tentativa + %d retries, depois desiste)", calls, wantCalls, liveSessionReconnectMaxAttempts)
		}
	})

	t.Run("stop chegando DURANTE a espera de backoff não dispara mais uma tentativa", func(t *testing.T) {
		calls := 0
		stopCh := make(chan struct{})
		liveSessionReconnectInitialDelay = 50 * time.Millisecond // folga pra fechar stopCh no meio da espera
		runLiveSessionLoopFn = func(sessionID, wsURL, mode string, stop <-chan struct{}, sessionZero bool) bool {
			calls++
			// nunca fecha stopCh aqui -- quem fecha é a goroutine abaixo, durante o delay de backoff
			return false
		}
		go func() {
			time.Sleep(10 * time.Millisecond)
			close(stopCh)
		}()
		runLiveSessionWithReconnect("s1", "ws://x", "normal", stopCh, false)
		if calls != 1 {
			t.Errorf("calls = %d, want 1 (stop durante o backoff não deveria disparar nova tentativa)", calls)
		}
	})
}

// TestCurrentUserName chama a Win32 API de verdade — qualquer processo
// (serviço, usuário, CI) tem um "usuário atual", diferente de
// captureForegroundWindow (precisa de desktop interativo ativo), então é
// seguro exercitar sem mock nenhum.
func TestCurrentUserName(t *testing.T) {
	username, err := currentUserName()
	if err != nil {
		t.Fatalf("currentUserName() erro inesperado: %v", err)
	}
	if username == "" {
		t.Error("currentUserName() devolveu string vazia")
	}
}

func TestSendSessionInfo(t *testing.T) {
	originalUserName := currentUserNameFn
	defer func() { currentUserNameFn = originalUserName }()

	t.Run("manda session-info com o username real", func(t *testing.T) {
		currentUserNameFn = func() (string, error) { return "ASS AUXILIAR01", nil }
		w := &fakeFrameWriter{}
		sendSessionInfo(w, "s1")

		if w.writes != 1 {
			t.Fatalf("writes = %d, want 1", w.writes)
		}
		if string(w.lastData) != `{"type":"session-info","remoteUser":"ASS AUXILIAR01"}` {
			t.Errorf("payload = %s, want session-info com remoteUser", w.lastData)
		}
	})

	t.Run("falha ao obter username não escreve nada (só loga)", func(t *testing.T) {
		currentUserNameFn = func() (string, error) { return "", fmt.Errorf("GetUserNameW falhou") }
		w := &fakeFrameWriter{}
		sendSessionInfo(w, "s1")

		if w.writes != 0 {
			t.Errorf("writes = %d, want 0 (não deveria escrever sem username)", w.writes)
		}
	})
}

// fakeScreenCapturer implementa screenCapturer sem GDI/DXGI real, mesmo
// padrão de fakeFrameWriter/fakeMessageReader neste arquivo.
type fakeScreenCapturer struct {
	captureFn func(quality int) ([]byte, error)
	closed    bool
}

func (f *fakeScreenCapturer) CaptureJPEG(quality int) ([]byte, error) { return f.captureFn(quality) }
func (f *fakeScreenCapturer) Bounds() (int, int)                      { return 1920, 1080 }
func (f *fakeScreenCapturer) Close()                                  { f.closed = true }

func TestSendLiveSessionFrame(t *testing.T) {
	t.Run("sucesso simples", func(t *testing.T) {
		w := &fakeFrameWriter{}
		failures := 0
		if !sendLiveSessionFrame(w, "s1", []byte("frame"), nil, &failures) {
			t.Fatal("esperava true no caminho de sucesso")
		}
		if w.writes != 1 {
			t.Errorf("writes = %d, want 1", w.writes)
		}
		if failures != 0 {
			t.Errorf("failures = %d, want 0", failures)
		}
	})

	t.Run("falha de captura não derruba a sessão", func(t *testing.T) {
		w := &fakeFrameWriter{}
		failures := 0
		if !sendLiveSessionFrame(w, "s1", nil, fmt.Errorf("falha de captura"), &failures) {
			t.Fatal("falha de captura não deveria encerrar a sessão")
		}
		if failures != 1 {
			t.Errorf("failures = %d, want 1", failures)
		}
		if w.writes != 0 {
			t.Errorf("writes = %d, want 0 (não deveria escrever sem frame capturado)", w.writes)
		}
	})

	t.Run("recupera após falhas consecutivas", func(t *testing.T) {
		transient := fmt.Errorf("falha transitória")
		w := &fakeFrameWriter{}
		failures := 0
		sendLiveSessionFrame(w, "s1", nil, transient, &failures)
		sendLiveSessionFrame(w, "s1", nil, transient, &failures)
		if failures != 2 {
			t.Fatalf("failures = %d, want 2 antes da recuperação", failures)
		}
		if !sendLiveSessionFrame(w, "s1", []byte("frame"), nil, &failures) {
			t.Fatal("esperava true na recuperação")
		}
		if failures != 0 {
			t.Errorf("failures = %d, want 0 após recuperação", failures)
		}
	})

	t.Run("falha de escrita encerra a sessão", func(t *testing.T) {
		w := &fakeFrameWriter{writeErr: fmt.Errorf("conexão morta")}
		failures := 0
		if sendLiveSessionFrame(w, "s1", []byte("frame"), nil, &failures) {
			t.Fatal("falha de escrita deveria encerrar a sessão (false)")
		}
	})
}

// Servidor fechou com código terminal (4000-4004): não reconecta, senão a
// sessão vira zumbi disputando a tela (3 capturas numa abertura, 21/12/2026).
func TestRunLiveSessionWithReconnectStopsOnTerminalClose(t *testing.T) {
	originalFn := runLiveSessionLoopFn
	originalInitial := liveSessionReconnectInitialDelay
	defer func() {
		runLiveSessionLoopFn = originalFn
		liveSessionReconnectInitialDelay = originalInitial
	}()
	liveSessionReconnectInitialDelay = time.Millisecond
	calls := 0
	stopCh := make(chan struct{})
	defer close(stopCh)
	runLiveSessionLoopFn = func(sessionID, wsURL, mode string, stop <-chan struct{}, sessionZero bool) bool {
		calls++
		return true
	}
	runLiveSessionWithReconnect("s1", "ws://x", "normal", stopCh, false)
	if calls != 1 {
		t.Errorf("calls = %d, want 1 (fechamento terminal não reconecta)", calls)
	}
}

func TestIsTerminalLiveSessionCloseCode(t *testing.T) {
	cases := map[int]bool{0: false, 1000: false, 1006: false, 3999: false, 4000: false, 4001: true, 4002: true, 4003: true, 4004: true, 4005: false}
	for code, want := range cases {
		if got := isTerminalLiveSessionCloseCode(code); got != want {
			t.Errorf("isTerminalLiveSessionCloseCode(%d) = %v, want %v", code, got, want)
		}
	}
}

type closeErrReader struct{ err error }

func (r closeErrReader) ReadMessage() (int, []byte, error) { return 0, nil, r.err }

func TestReadLiveSessionInputReturnsCloseCode(t *testing.T) {
	if got := readLiveSessionInput(closeErrReader{&websocket.CloseError{Code: 4000, Text: "sessão inexistente"}}, "normal", "s1", nil); got != 4000 {
		t.Errorf("close 4000 devolveu %d", got)
	}
	if got := readLiveSessionInput(closeErrReader{errors.New("conexão resetada")}, "normal", "s1", nil); got != 0 {
		t.Errorf("erro de rede devolveu %d, want 0", got)
	}
}

// stubFrameWriter: escrita sempre OK (ou sempre falha).
type stubFrameWriter struct{ fail bool }

func (f *stubFrameWriter) WriteMessageWithDeadline(int, []byte, time.Time) error {
	if f.fail {
		return errors.New("conexão morta")
	}
	return nil
}

type countingCapturer struct{}

func (countingCapturer) CaptureJPEG(int) ([]byte, error) { return []byte{1}, nil }
func (countingCapturer) Bounds() (int, int)              { return 1, 1 }
func (countingCapturer) Close()                          {}

func TestRunLiveSessionFrames(t *testing.T) {
	orig := selectLiveSessionCapturerFn
	t.Cleanup(func() { selectLiveSessionCapturerFn = orig })
	created := 0
	selectLiveSessionCapturerFn = func(bool) (screenCapturer, string) {
		created++
		return countingCapturer{}, "fake"
	}
	exitedWith := func(code int32) *liveSessionReader {
		r := &liveSessionReader{exit: make(chan struct{})}
		r.code.Store(code)
		close(r.exit)
		return r
	}

	t.Run("close 4004 devolve terminal e não cria capturer", func(t *testing.T) {
		created = 0
		if !runLiveSessionFrames("s1", &stubFrameWriter{}, make(chan struct{}), exitedWith(4004), false) {
			t.Error("4004 deveria ser terminal")
		}
		if created != 0 {
			t.Errorf("capturer criado %d vez(es) com a leitora já encerrada -- é a captura zumbi", created)
		}
	})

	t.Run("queda de rede (1006/0) não é terminal", func(t *testing.T) {
		for _, code := range []int32{1006, 0, 4000} {
			if runLiveSessionFrames("s1", &stubFrameWriter{}, make(chan struct{}), exitedWith(code), false) {
				t.Errorf("código %d não deveria ser terminal", code)
			}
		}
	})

	t.Run("stop explícito não é terminal e cria capturer só depois do 1o tick", func(t *testing.T) {
		created = 0
		stop := make(chan struct{})
		r := &liveSessionReader{exit: make(chan struct{})}
		go func() { time.Sleep(350 * time.Millisecond); close(stop) }()
		if runLiveSessionFrames("s1", &stubFrameWriter{}, stop, r, false) {
			t.Error("stop explícito não é terminal")
		}
		if created != 1 {
			t.Errorf("capturer criado %d vez(es), want 1 (um por sessão)", created)
		}
	})

	t.Run("falha de escrita sem close do servidor espera o grace e não é terminal", func(t *testing.T) {
		r := &liveSessionReader{exit: make(chan struct{})}
		start := time.Now()
		if runLiveSessionFrames("s1", &stubFrameWriter{fail: true}, make(chan struct{}), r, false) {
			t.Error("sem código do servidor não pode ser terminal")
		}
		if time.Since(start) < liveSessionReaderGrace {
			t.Error("deveria esperar o grace pela leitora")
		}
	})
}

// 4000 com a sessão viva: o balanceador mandou o WebSocket pra VM que não
// registrou a sessão. Tenta de novo rápido, sem gastar as tentativas de queda
// de rede (o operador via tela preta "Conectado" por até 31s).
func TestRunLiveSessionWithReconnectWrongServer(t *testing.T) {
	origFn := runLiveSessionLoopFn
	origInitial, origAttempts, origWrong := liveSessionReconnectInitialDelay, liveSessionReconnectMaxAttempts, liveSessionWrongServerDelay
	t.Cleanup(func() {
		runLiveSessionLoopFn = origFn
		liveSessionReconnectInitialDelay, liveSessionReconnectMaxAttempts, liveSessionWrongServerDelay = origInitial, origAttempts, origWrong
	})
	liveSessionReconnectInitialDelay = time.Hour // se cair no backoff comum, o teste trava
	liveSessionWrongServerDelay = time.Millisecond

	t.Run("4000 repete rápido até achar o servidor certo", func(t *testing.T) {
		calls := 0
		stopCh := make(chan struct{})
		runLiveSessionLoopFn = func(sid, _, _ string, _ <-chan struct{}, _ bool) bool {
			calls++
			if calls == liveSessionWrongServerMaxRetries+1 {
				close(stopCh)
				return false
			}
			recordLiveSessionCloseCode(sid, 4000)
			return false
		}
		runLiveSessionWithReconnect("s1", "ws://x", "normal", stopCh, false)
		if calls != liveSessionWrongServerMaxRetries+1 {
			t.Errorf("calls = %d, want %d", calls, liveSessionWrongServerMaxRetries+1)
		}
	})

	t.Run("4000 sem fim acaba desistindo", func(t *testing.T) {
		liveSessionReconnectInitialDelay = time.Millisecond
		liveSessionReconnectMaxAttempts = 2
		calls := 0
		runLiveSessionLoopFn = func(sid, _, _ string, _ <-chan struct{}, _ bool) bool {
			calls++
			recordLiveSessionCloseCode(sid, 4000)
			return false
		}
		runLiveSessionWithReconnect("s2", "ws://x", "normal", make(chan struct{}), false)
		if want := 1 + liveSessionWrongServerMaxRetries + 2; calls != want {
			t.Errorf("calls = %d, want %d", calls, want)
		}
	})
}
