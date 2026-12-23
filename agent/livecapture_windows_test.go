package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func solidJPEG(t *testing.T, w, h int, c color.Color, extra func(*image.RGBA)) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(img, img.Bounds(), &image.Uniform{C: c}, image.Point{}, draw.Src)
	if extra != nil {
		extra(img)
	}
	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: defaultJPEGQuality}); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// recordingWriter guarda o que a sessão mandou pro servidor.
type recordingWriter struct {
	mu     sync.Mutex
	frames int
	texts  []string
}

func (w *recordingWriter) WriteMessageWithDeadline(kind int, data []byte, _ time.Time) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if kind == websocket.TextMessage {
		w.texts = append(w.texts, string(data))
	} else {
		w.frames++
	}
	return nil
}

func (w *recordingWriter) frameCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.frames
}

func (w *recordingWriter) captureStates() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	var states []string
	for _, txt := range w.texts {
		var m struct{ Type, State, Reason string }
		if json.Unmarshal([]byte(txt), &m) == nil && m.Type == "capture-status" {
			states = append(states, strings.TrimSuffix(m.State+"/"+m.Reason, "/"))
		}
	}
	return states
}

// captureLab troca a criação de capturer por uma controlada pelo teste e
// registra a ordem de criação/fechamento.
type captureLab struct {
	mu   sync.Mutex
	open int
	// maxOpen: quantas capturas chegaram a existir juntas.
	maxOpen int
	created int
	frame   func(n int) ([]byte, error) // n = número da captura (1, 2...)
	// onClose, se houver, roda antes de a captura contar como fechada.
	onClose func()
}

type labCapturer struct {
	lab  *captureLab
	n    int
	once sync.Once
}

func (c *labCapturer) CaptureJPEG(int) ([]byte, error) { return c.lab.frame(c.n) }
func (c *labCapturer) Bounds() (int, int)              { return 1, 1 }
func (c *labCapturer) Close() {
	c.once.Do(func() {
		if c.lab.onClose != nil {
			c.lab.onClose()
		}
		c.lab.mu.Lock()
		defer c.lab.mu.Unlock()
		c.lab.open--
	})
}

func (l *captureLab) counts() (created, open, maxOpen int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.created, l.open, l.maxOpen
}

func newCaptureLab(t *testing.T, frame func(n int) ([]byte, error)) *captureLab {
	t.Helper()
	l := &captureLab{frame: frame}
	origSelect, origAfter, origRestart := selectLiveSessionCapturerFn, captureUnhealthyAfter, captureRestartDelay
	t.Cleanup(func() {
		selectLiveSessionCapturerFn, captureUnhealthyAfter, captureRestartDelay = origSelect, origAfter, origRestart
	})
	captureUnhealthyAfter, captureRestartDelay = 150*time.Millisecond, 10*time.Millisecond
	selectLiveSessionCapturerFn = func(bool) (screenCapturer, string) {
		l.mu.Lock()
		defer l.mu.Unlock()
		l.created++
		l.open++
		l.maxOpen = max(l.maxOpen, l.open)
		return &labCapturer{lab: l, n: l.created}, "fake"
	}
	return l
}

// openLabSession roda o loop de quadros de uma sessão até stop().
func openLabSession(sid string) (w *recordingWriter, stop func()) {
	w = &recordingWriter{}
	stopCh, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		runLiveSessionFrames(sid, w, stopCh, &liveSessionReader{exit: make(chan struct{})}, false)
	}()
	return w, func() { close(stopCh); <-done }
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("não aconteceu em 5s: %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// O Windows só dá uma duplicação DXGI por processo: a 2a sessão caía no GDI,
// preto na tela de bloqueio (DANIELA-ESC, 23/12/2026).
func TestLiveSessionsShareOneCapture(t *testing.T) {
	lab := newCaptureLab(t, func(int) ([]byte, error) { return []byte{1}, nil })
	w1, stop1 := openLabSession("s1")
	w2, stop2 := openLabSession("s2")
	waitFor(t, "as duas sessões com imagem", func() bool { return w1.frameCount() > 1 && w2.frameCount() > 1 })
	if created, _, _ := lab.counts(); created != 1 {
		t.Errorf("capturas criadas = %d, want 1 pras duas sessões", created)
	}

	stop1()
	before := w2.frameCount()
	waitFor(t, "a 2a sessão continuar depois da 1a sair", func() bool { return w2.frameCount() > before+1 })
	stop2()
	if _, open, _ := lab.counts(); open != 0 {
		t.Errorf("capturas abertas = %d depois da última sessão sair, want 0", open)
	}

	w3, stop3 := openLabSession("s3")
	defer stop3()
	waitFor(t, "sessão nova com imagem", func() bool { return w3.frameCount() > 0 })
	if created, _, maxOpen := lab.counts(); created != 2 || maxOpen != 1 {
		t.Errorf("created=%d maxOpen=%d, want 2 e nunca duas abertas juntas", created, maxOpen)
	}
}

func TestLiveSessionBlackImage(t *testing.T) {
	black := solidJPEG(t, 640, 480, color.Black, nil)
	good := solidJPEG(t, 640, 480, color.White, nil)

	t.Run("captura nova resolve: sem aviso", func(t *testing.T) {
		lab := newCaptureLab(t, func(n int) ([]byte, error) {
			if n == 1 {
				return black, nil
			}
			return good, nil
		})
		w, stop := openLabSession("s1")
		waitFor(t, "captura refeita", func() bool { created, _, _ := lab.counts(); return created == 2 })
		time.Sleep(4 * captureUnhealthyAfter)
		stop()
		if created, _, _ := lab.counts(); created != 2 {
			t.Errorf("created = %d, want 2 (imagem boa não refaz)", created)
		}
		if got := strings.Join(w.captureStates(), ","); got != "ok" {
			t.Errorf("avisos = %q, want só ok", got)
		}
	})

	t.Run("continua preta: avisa o motivo e depois a volta", func(t *testing.T) {
		var mu sync.Mutex
		frame := black
		newCaptureLab(t, func(int) ([]byte, error) { mu.Lock(); defer mu.Unlock(); return frame, nil })
		w, stop := openLabSession("s1")
		defer stop()
		waitFor(t, "aviso de tela preta", func() bool { return strings.Contains(strings.Join(w.captureStates(), ","), "black/") })
		mu.Lock()
		frame = good
		mu.Unlock()
		waitFor(t, "aviso de volta ao normal", func() bool { s := w.captureStates(); return s[len(s)-1] == "ok" })
	})

	t.Run("captura que só falha também avisa", func(t *testing.T) {
		newCaptureLab(t, func(int) ([]byte, error) { return nil, errors.New("ACCESS_LOST") })
		w, stop := openLabSession("s1")
		defer stop()
		waitFor(t, "aviso de falha", func() bool { return strings.Contains(strings.Join(w.captureStates(), ","), "failing/") })
	})
}

// Um panic na captura (driver) não pode deixar as sessões com imagem
// congelada e "Conectado".
func TestLiveCaptureSurvivesPanic(t *testing.T) {
	lab := newCaptureLab(t, func(n int) ([]byte, error) {
		if n == 1 {
			panic("driver")
		}
		return []byte{1}, nil
	})
	w, stop := openLabSession("s1")
	waitFor(t, "imagem depois do panic", func() bool { return w.frameCount() > 0 })
	stop()
	if created, open, _ := lab.counts(); created != 2 || open != 0 {
		t.Errorf("created=%d open=%d, want 2 e 0", created, open)
	}
}

func TestFrameIsBlack(t *testing.T) {
	cases := []struct {
		name string
		data []byte
		want bool
	}{
		{"preta 1080p", solidJPEG(t, 1920, 1080, color.Black, nil), true},
		{"preta de tamanho ímpar (RDP)", solidJPEG(t, 1730, 897, color.Black, nil), true},
		{"cinza-escuro", solidJPEG(t, 1920, 1080, color.Gray{Y: 30}, nil), false},
		{"preta com um texto pequeno", solidJPEG(t, 1920, 1080, color.Black, func(img *image.RGBA) {
			draw.Draw(img, image.Rect(900, 500, 940, 512), image.White, image.Point{}, draw.Src)
		}), false},
		{"não é JPEG", []byte{1}, false},
		{"vazia", nil, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := frameIsBlack(c.data); got != c.want {
				t.Errorf("got %v, want %v (%d bytes)", got, c.want, len(c.data))
			}
		})
	}
}

func TestSessionProblemReason(t *testing.T) {
	origEnum, origConsole := enumerateSessionsFn, consoleSessionIDFn
	t.Cleanup(func() { enumerateSessionsFn, consoleSessionIDFn = origEnum, origConsole })
	console := uint32(2)
	consoleSessionIDFn = func() (uint32, error) { return console, nil }
	state := wtsStateActive
	enumerateSessionsFn = func() ([]sessionInfo, error) { return []sessionInfo{{ID: 1, State: state}}, nil }

	if got := sessionProblemReason(1); got != "remote-desktop" {
		t.Errorf("ativa fora do console = %q", got)
	}
	state = wtsStateDisconnected
	if got := sessionProblemReason(1); got != "disconnected" {
		t.Errorf("desconectada = %q", got)
	}
	state, console = wtsStateActive, 1
	if got := sessionProblemReason(1); got != "unknown" {
		t.Errorf("ativa no console = %q", got)
	}
}

func TestCaptureStatusSender(t *testing.T) {
	var s captureStatusSender
	w := &recordingWriter{}
	reason := "remote-desktop"
	origReason := captureProblemReasonFn
	t.Cleanup(func() { captureProblemReasonFn = origReason })
	captureProblemReasonFn = func() string { return reason }
	t0 := time.Date(2026, 12, 23, 19, 0, 0, 0, time.UTC)
	s.send(w, captureOK, t0)
	s.send(w, captureOK, t0.Add(time.Hour))
	s.send(w, captureBlack, t0.Add(time.Hour))
	reason = "disconnected"
	s.send(w, captureBlack, t0.Add(time.Hour+captureStatusRepeat-time.Second))
	s.send(w, captureBlack, t0.Add(time.Hour+captureStatusRepeat))
	s.send(w, captureOK, t0.Add(2*time.Hour))
	if got := strings.Join(w.captureStates(), ","); got != "ok,black/remote-desktop,black/disconnected,ok" {
		t.Errorf("avisos = %q", got)
	}
}

// Sessão que abre enquanto a última ainda está fechando espera a captura
// antiga soltar o DXGI.
func TestLiveSessionWaitsPreviousCaptureClose(t *testing.T) {
	lab := newCaptureLab(t, func(int) ([]byte, error) { return []byte{1}, nil })
	closing, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	lab.onClose = func() { once.Do(func() { close(closing); <-release }) }

	w1, stop1 := openLabSession("s1")
	waitFor(t, "1a sessão com imagem", func() bool { return w1.frameCount() > 0 })
	stopped := make(chan struct{})
	go func() { defer close(stopped); stop1() }()
	<-closing

	w2, stop2 := openLabSession("s2")
	defer stop2()
	time.Sleep(400 * time.Millisecond)
	if created, _, _ := lab.counts(); created != 1 {
		t.Errorf("created = %d com a captura antiga ainda aberta, want 1", created)
	}
	close(release)
	<-stopped
	waitFor(t, "2a sessão com imagem", func() bool { return w2.frameCount() > 0 })
	if created, _, maxOpen := lab.counts(); created != 2 || maxOpen != 1 {
		t.Errorf("created=%d maxOpen=%d, want 2 e nunca duas abertas juntas", created, maxOpen)
	}
}

// Driver preso: o último quadro não pode ser reenviado como se fosse atual.
func TestLiveCaptureStuckInDriver(t *testing.T) {
	origStale := captureStaleAfter
	t.Cleanup(func() { captureStaleAfter = origStale })
	captureStaleAfter = 300 * time.Millisecond
	var calls atomic.Int32
	release := make(chan struct{})
	newCaptureLab(t, func(int) ([]byte, error) {
		if calls.Add(1) == 2 {
			<-release
		}
		return []byte{1}, nil
	})
	w, stop := openLabSession("s1")
	defer stop()
	waitFor(t, "aviso de captura presa", func() bool { return strings.Contains(strings.Join(w.captureStates(), ","), "failing/") })
	frozen := w.frameCount()
	time.Sleep(300 * time.Millisecond)
	if got := w.frameCount(); got != frozen {
		t.Errorf("quadro velho reenviado: %d -> %d", frozen, got)
	}
	close(release)
	waitFor(t, "imagem de volta", func() bool { s := w.captureStates(); return w.frameCount() > frozen && s[len(s)-1] == "ok" })
}

// Nos tempos de produção a 2a recriação vence junto com o limiar (6s) e não
// pode adiar o aviso.
func TestCaptureHealthWarnsOnSecondRecreate(t *testing.T) {
	black := solidJPEG(t, 64, 48, color.Black, nil)
	t0 := time.Date(2026, 12, 23, 19, 0, 0, 0, time.UTC)
	h := captureHealth{state: captureOK}
	h.observe(t0, black, nil)
	h.recreated(t0.Add(captureUnhealthyAfter))
	h.observe(t0.Add(captureUnhealthyAfter), black, nil)
	if h.state != captureOK {
		t.Fatalf("avisou antes de dar tempo pra captura nova: %q", h.state)
	}
	h.recreated(t0.Add(2 * captureUnhealthyAfter))
	if h.state != captureBlack {
		t.Errorf("estado = %q aos %s, want %q", h.state, 2*captureUnhealthyAfter, captureBlack)
	}
}

// Troca de desktop com imagem boa não é tentativa de conserto: se a desktop
// nova vier preta, ainda falta refazer a captura antes de avisar.
func TestCaptureHealthDesktopSwitchIsNotRetry(t *testing.T) {
	black := solidJPEG(t, 64, 48, color.Black, nil)
	t0 := time.Date(2026, 12, 23, 19, 0, 0, 0, time.UTC)
	h := captureHealth{state: captureOK}
	h.recreated(t0)
	h.observe(t0, black, nil)
	h.observe(t0.Add(captureUnhealthyAfter), black, nil)
	if h.state != captureOK || !h.stuck(t0.Add(captureUnhealthyAfter)) {
		t.Errorf("estado = %q, want pedir captura nova sem avisar ainda", h.state)
	}
}

func TestLiveCaptureRepeatedPanicWarns(t *testing.T) {
	newCaptureLab(t, func(int) ([]byte, error) { panic("driver") })
	w, stop := openLabSession("s1")
	defer stop()
	waitFor(t, "aviso de falha", func() bool { return strings.Contains(strings.Join(w.captureStates(), ","), "failing/") })
}

// O print do monitoramento sai a cada 4s no mesmo processo: com captura
// própria, ele tomava o DXGI da sessão ao vivo.
func TestScreenshotSharesLiveCapture(t *testing.T) {
	lab := newCaptureLab(t, func(int) ([]byte, error) { return []byte{7}, nil })
	origNew := newScreenCapturerFn
	t.Cleanup(func() { newScreenCapturerFn = origNew })
	newScreenCapturerFn = func() (screenCapturer, string) { return selectLiveSessionCapturerFn(false) }

	w, stop := openLabSession("s1")
	waitFor(t, "sessão com imagem", func() bool { return w.frameCount() > 0 })
	data, err := captureOneScreenshotJPEG(defaultJPEGQuality)
	if err != nil || !bytes.Equal(data, []byte{7}) {
		t.Errorf("print = %v, %v", data, err)
	}
	before := w.frameCount()
	waitFor(t, "sessão seguir depois do print", func() bool { return w.frameCount() > before })
	stop()
	if created, open, _ := lab.counts(); created != 1 || open != 0 {
		t.Errorf("created=%d open=%d, want 1 e 0", created, open)
	}
}

// Driver preso não pode segurar a resposta do print até estourar o prazo.
func TestScreenshotWithStuckDriverUsesGDI(t *testing.T) {
	release := make(chan struct{})
	lab := newCaptureLab(t, func(int) ([]byte, error) { <-release; return []byte{1}, nil })
	origGDI, origWait := captureScreenJPEGFn, captureOneScreenshotMaxWait
	t.Cleanup(func() { captureScreenJPEGFn, captureOneScreenshotMaxWait = origGDI, origWait })
	captureOneScreenshotMaxWait = 200 * time.Millisecond
	captureScreenJPEGFn = func(int) ([]byte, error) { return []byte{9}, nil }

	start := time.Now()
	data, err := captureOneScreenshotJPEG(defaultJPEGQuality)
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("print levou %s", took)
	}
	if err != nil || !bytes.Equal(data, []byte{9}) {
		t.Errorf("print = %v, %v, want o do GDI", data, err)
	}
	close(release)
	waitFor(t, "captura presa fechar", func() bool { _, open, _ := lab.counts(); return open == 0 })
}

func TestScreenshotNotLostWhenCloseHangs(t *testing.T) {
	release := make(chan struct{})
	lab := newCaptureLab(t, func(int) ([]byte, error) { return []byte{7}, nil })
	lab.onClose = func() { <-release }
	start := time.Now()
	data, err := captureOneScreenshotJPEG(defaultJPEGQuality)
	if took := time.Since(start); err != nil || !bytes.Equal(data, []byte{7}) || took > 3*time.Second {
		t.Errorf("print = %v, %v em %s, want o quadro sem esperar o fechamento", data, err, took)
	}
	close(release)
	waitFor(t, "captura fechar", func() bool { _, open, _ := lab.counts(); return open == 0 })
}
