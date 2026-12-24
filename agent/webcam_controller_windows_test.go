package main

import (
	"bytes"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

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

func withFakeWebcam(t *testing.T, cap webcamCapturer, err error) {
	t.Helper()
	orig := newWebcamCapturerFn
	newWebcamCapturerFn = func() (webcamCapturer, error) { return cap, err }
	t.Cleanup(func() {
		newWebcamCapturerFn = orig
		webcamMu.Lock()
		for id := range webcamSessions {
			delete(webcamSessions, id)
		}
		webcamMu.Unlock()
	})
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

func TestWebcamStartInUseReportsAndRegistersNothing(t *testing.T) {
	withFakeWebcam(t, nil, errWebcamInUse)
	w := newRecWriter()

	applyWebcamControl("webcam-start", "sess-2", w)
	st := statusState(w.waitFor(t, "status in-use", func(m recMsg) bool { return statusState(m) != "" }))
	if st != webcamStateInUse {
		t.Fatalf("status = %q, quer in-use", st)
	}
	webcamMu.Lock()
	_, ok := webcamSessions["sess-2"]
	webcamMu.Unlock()
	if ok {
		t.Error("sessão de webcam não devia ter sido registrada quando a câmera está em uso")
	}
}

func TestWebcamStartIsIdempotent(t *testing.T) {
	fake := &fakeWebcamCapturer{}
	withFakeWebcam(t, fake, nil)
	w := newRecWriter()

	applyWebcamControl("webcam-start", "sess-3", w)
	w.waitFor(t, "status on", func(m recMsg) bool { return statusState(m) == webcamStateOn })
	applyWebcamControl("webcam-start", "sess-3", w) // 2ª vez: não abre outra câmera
	stopWebcamForSession("sess-3")

	// Só uma sessão/câmera deve ter existido.
	webcamMu.Lock()
	n := len(webcamSessions)
	webcamMu.Unlock()
	if n != 0 {
		t.Errorf("sobraram %d sessões de webcam após o stop", n)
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
