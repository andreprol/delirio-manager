package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// stubCameraHolder troca a detecção/kill do holder por stubs e zera o delay de
// reabertura. Restaura tudo no fim do teste.
func stubCameraHolder(t *testing.T, name string, pid uint32, kill func(uint32, string) error) {
	t.Helper()
	origHolder, origKill, origDelay := cameraHolderFn, killProcessFn, webcamKillReleaseDelay
	t.Cleanup(func() { cameraHolderFn, killProcessFn, webcamKillReleaseDelay = origHolder, origKill, origDelay })
	exePath := ""
	if pid != 0 {
		exePath = `C:\` + name // holder com PID sempre tem caminho (pro reconfirm do kill)
	}
	cameraHolderFn = func() (string, uint32, string) { return name, pid, exePath }
	killProcessFn = kill
	webcamKillReleaseDelay = 0
}

func TestWebcamInUseReportsHolder(t *testing.T) {
	withFakeWebcam(t, nil, errWebcamInUse)
	stubCameraHolder(t, "Zoom.exe", 4321, func(uint32, string) error { return nil })

	w := newRecWriter()
	applyWebcamControl("webcam-start", "sess-inuse", w)

	m := w.waitFor(t, "in-use com holder", func(m recMsg) bool { return statusState(m) == webcamStateInUse })
	var x map[string]string
	_ = json.Unmarshal(m.data, &x)
	if x["holder"] != "Zoom.exe" || x["holderPid"] != "4321" {
		t.Fatalf("status in-use sem o holder certo: %v", x)
	}
}

func TestWebcamKillHolderKillsAndRetries(t *testing.T) {
	withFakeWebcam(t, &fakeWebcamCapturer{}, nil) // câmera abre após o kill
	var killed uint32
	stubCameraHolder(t, "Zoom.exe", 4321, func(pid uint32, _ string) error { atomic.StoreUint32(&killed, pid); return nil })

	w := newRecWriter()
	applyWebcamKillHolder("sess-kill", w)

	if st := statusState(w.waitFor(t, "on após kill", func(m recMsg) bool { return statusState(m) == webcamStateOn })); st != webcamStateOn {
		t.Fatalf("após kill status = %q, quer on", st)
	}
	if k := atomic.LoadUint32(&killed); k != 4321 {
		t.Fatalf("killProcess chamado com pid %d, quer 4321", k)
	}
	stopWebcamForSession("sess-kill")
}

// Segurança: sem holder identificável, NUNCA mata processo (o comando do painel
// não vira "matar qualquer coisa").
func TestWebcamKillHolderSemHolderNaoMata(t *testing.T) {
	killed := false
	stubCameraHolder(t, "", 0, func(uint32, string) error { killed = true; return nil })

	w := newRecWriter()
	applyWebcamKillHolder("sess-x", w)

	if st := statusState(w.waitFor(t, "in-use sem matar", func(m recMsg) bool { return statusState(m) == webcamStateInUse })); st != webcamStateInUse {
		t.Fatalf("status = %q, quer in-use", st)
	}
	if killed {
		t.Fatal("sem holder identificado não pode chamar killProcess")
	}
}

func TestWebcamKillHolderErroReportado(t *testing.T) {
	stubCameraHolder(t, "Zoom.exe", 50, func(uint32, string) error { return errors.New("acesso negado") })

	w := newRecWriter()
	applyWebcamKillHolder("sess-e", w)

	if st := statusState(w.waitFor(t, "in-use após erro", func(m recMsg) bool { return statusState(m) == webcamStateInUse })); st != webcamStateInUse {
		t.Fatalf("status = %q, quer in-use (erro reportado, sem travar)", st)
	}
}

// fakeWebcamCapturer: câmera falsa que devolve um JPEG fixo e conta aberturas/fechamentos.
type fakeWebcamCapturer struct {
	mu       sync.Mutex
	closed   int
	captures int
}

func (f *fakeWebcamCapturer) CaptureJPEG() ([]byte, error) {
	f.mu.Lock()
	f.captures++
	f.mu.Unlock()
	return []byte{0xFF, 0xD8, 0x42}, nil
}
func (f *fakeWebcamCapturer) Close() {
	f.mu.Lock()
	f.closed++
	f.mu.Unlock()
}

type recMsg struct {
	kind int
	data []byte
}

type recWriter struct{ ch chan recMsg }

func newRecWriter() *recWriter { return &recWriter{ch: make(chan recMsg, 256)} }
func (r *recWriter) WriteMessageWithDeadline(kind int, data []byte, _ time.Time) error {
	r.ch <- recMsg{kind, append([]byte(nil), data...)}
	return nil
}

// waitFor devolve a 1ª mensagem que casa com pred, ou falha no timeout.
func (r *recWriter) waitFor(t *testing.T, what string, pred func(recMsg) bool) recMsg {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case m := <-r.ch:
			if pred(m) {
				return m
			}
		case <-deadline:
			t.Fatalf("timeout esperando %s", what)
		}
	}
}

func statusState(m recMsg) string {
	var x map[string]string
	if m.kind != websocket.TextMessage || json.Unmarshal(m.data, &x) != nil || x["type"] != "webcam-status" {
		return ""
	}
	return x["state"]
}

// withFakeWebcam troca a captura por uma falsa, encurta o intervalo de quadro e
// devolve o contador de aberturas da câmera (pra provar que duas sessões abrem
// UMA só). Reseta o hub no fim.
func withFakeWebcam(t *testing.T, cap webcamCapturer, err error) *int32 {
	t.Helper()
	origFn := newWebcamCapturerFn
	origInterval := webcamFrameInterval
	var opens int32
	newWebcamCapturerFn = func() (webcamCapturer, error) {
		atomic.AddInt32(&opens, 1)
		return cap, err
	}
	webcamFrameInterval = 5 * time.Millisecond
	t.Cleanup(func() {
		newWebcamCapturerFn = origFn
		webcamFrameInterval = origInterval
		webcamHubInst.mu.Lock()
		webcamHubInst.writers = map[string]frameWriter{}
		webcamHubInst.running = false
		webcamHubInst.state = ""
		webcamHubInst.done = nil
		webcamHubInst.mu.Unlock()
	})
	return &opens
}

func hubWriterCount() int {
	webcamHubInst.mu.Lock()
	defer webcamHubInst.mu.Unlock()
	return len(webcamHubInst.writers)
}

func TestWebcamStartSendsOnThenFrames(t *testing.T) {
	fake := &fakeWebcamCapturer{}
	withFakeWebcam(t, fake, nil)
	w := newRecWriter()

	applyWebcamControl("webcam-start", "sess-1", w)
	if st := statusState(w.waitFor(t, "status on", func(m recMsg) bool { return statusState(m) != "" })); st != webcamStateOn {
		t.Fatalf("primeiro status = %q, quer on", st)
	}
	frame := w.waitFor(t, "quadro de webcam", func(m recMsg) bool { return m.kind == websocket.BinaryMessage })
	if !bytes.HasPrefix(frame.data, webcamFrameMagic) {
		t.Errorf("quadro sem carimbo WCAM")
	}

	stopWebcamForSession("sess-1")
	if st := statusState(w.waitFor(t, "status off", func(m recMsg) bool { return statusState(m) == webcamStateOff })); st != webcamStateOff {
		t.Errorf("status final = %q, quer off", st)
	}
	fake.mu.Lock()
	closed := fake.closed
	fake.mu.Unlock()
	if closed != 1 {
		t.Errorf("câmera fechada %d vezes, quer 1", closed)
	}
}

// panicCapturer: CaptureJPEG estoura, como um syscall COM/Media Foundation que
// dá panic. Prova que runGuarded recupera -- sem o recover, o panic na goroutine
// derruba o binário de teste (e o processo do agent) inteiro.
type panicCapturer struct{ closed int32 }

func (p *panicCapturer) CaptureJPEG() ([]byte, error) { panic("boom na captura da webcam") }
func (p *panicCapturer) Close()                        { atomic.AddInt32(&p.closed, 1) }

func TestWebcamPanicRecoversAndResetsHub(t *testing.T) {
	withFakeWebcam(t, &panicCapturer{}, nil)
	w := newRecWriter()

	applyWebcamControl("webcam-start", "sess-panic", w)

	// Recuperado: writer recebe "error" (não trava), hub volta a running=false
	// sem writers -- pronto pra um webcam-start novo.
	if st := statusState(w.waitFor(t, "status error após panic", func(m recMsg) bool { return statusState(m) == webcamStateError })); st != webcamStateError {
		t.Fatalf("status após panic = %q, quer %q", st, webcamStateError)
	}
	deadline := time.After(2 * time.Second)
	for {
		webcamHubInst.mu.Lock()
		running, n := webcamHubInst.running, len(webcamHubInst.writers)
		webcamHubInst.mu.Unlock()
		if !running && n == 0 {
			return
		}
		select {
		case <-deadline:
			t.Fatalf("hub não resetou após panic: running=%v writers=%d", running, n)
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// Regressão da auto-contenção (DANIELA-ESC, 23/12): duas sessões ao vivo pra uma
// máquina têm que compartilhar UM capturer, nunca abrir a câmera duas vezes.
func TestWebcamTwoSessionsShareOneCapturer(t *testing.T) {
	fake := &fakeWebcamCapturer{}
	opens := withFakeWebcam(t, fake, nil)
	w1, w2 := newRecWriter(), newRecWriter()

	applyWebcamControl("webcam-start", "sA", w1)
	w1.waitFor(t, "on A", func(m recMsg) bool { return statusState(m) == webcamStateOn })
	applyWebcamControl("webcam-start", "sB", w2)
	w2.waitFor(t, "on B", func(m recMsg) bool { return statusState(m) == webcamStateOn })
	w1.waitFor(t, "quadro A", func(m recMsg) bool { return m.kind == websocket.BinaryMessage })
	w2.waitFor(t, "quadro B", func(m recMsg) bool { return m.kind == websocket.BinaryMessage })

	if o := atomic.LoadInt32(opens); o != 1 {
		t.Fatalf("câmera aberta %d vezes com 2 sessões, quer 1 (auto-contenção)", o)
	}

	stopWebcamForSession("sA") // para uma: a outra continua vendo
	w2.waitFor(t, "quadro B pós-stop A", func(m recMsg) bool { return m.kind == websocket.BinaryMessage })
	fake.mu.Lock()
	closedAfterOne := fake.closed
	fake.mu.Unlock()
	if closedAfterOne != 0 {
		t.Errorf("câmera fechada cedo (%d) com 1 sessão ainda vendo", closedAfterOne)
	}

	stopWebcamForSession("sB") // para a última: fecha
	fake.mu.Lock()
	closed := fake.closed
	fake.mu.Unlock()
	if closed != 1 {
		t.Errorf("câmera fechada %d vezes, quer 1", closed)
	}
}

func TestWebcamStartInUseReportsAndRegistersNothing(t *testing.T) {
	withFakeWebcam(t, nil, errWebcamInUse)
	w := newRecWriter()

	applyWebcamControl("webcam-start", "sess-2", w)
	st := statusState(w.waitFor(t, "status in-use", func(m recMsg) bool { return statusState(m) != "" }))
	if st != webcamStateInUse {
		t.Fatalf("status = %q, quer in-use", st)
	}
	// Espera a geração falha limpar o writer.
	deadline := time.After(2 * time.Second)
	for hubWriterCount() != 0 {
		select {
		case <-deadline:
			t.Fatal("writer não foi limpo após falha de abertura (câmera em uso)")
		case <-time.After(5 * time.Millisecond):
		}
	}
}

func TestWebcamStartIsIdempotent(t *testing.T) {
	fake := &fakeWebcamCapturer{}
	opens := withFakeWebcam(t, fake, nil)
	w := newRecWriter()

	applyWebcamControl("webcam-start", "sess-3", w)
	w.waitFor(t, "status on", func(m recMsg) bool { return statusState(m) == webcamStateOn })
	applyWebcamControl("webcam-start", "sess-3", w) // 2ª vez: não abre outra câmera
	stopWebcamForSession("sess-3")

	if o := atomic.LoadInt32(opens); o != 1 {
		t.Errorf("câmera aberta %d vezes, quer 1 (start idempotente)", o)
	}
	if n := hubWriterCount(); n != 0 {
		t.Errorf("sobraram %d writers de webcam após o stop", n)
	}
}

func TestHandleWebcamControlAllowedInShadow(t *testing.T) {
	fake := &fakeWebcamCapturer{}
	withFakeWebcam(t, fake, nil)
	w := newRecWriter()

	handleLiveSessionInput([]byte(`{"type":"webcam-start"}`), "shadow", "sess-sh", w)
	st := statusState(w.waitFor(t, "status", func(m recMsg) bool { return statusState(m) != "" }))
	if st != webcamStateOn {
		t.Fatalf("webcam em Shadow: status=%q, quer on (devia ser tratada, não descartada)", st)
	}
	stopWebcamForSession("sess-sh")
}

func TestHandleMouseStillDroppedInShadow(t *testing.T) {
	w := newRecWriter()
	handleLiveSessionInput([]byte(`{"type":"mousemove","x":1,"y":2}`), "shadow", "s", w)
	select {
	case m := <-w.ch:
		t.Fatalf("Shadow não deve agir em mouse; veio mensagem kind=%d", m.kind)
	case <-time.After(150 * time.Millisecond):
	}
}
