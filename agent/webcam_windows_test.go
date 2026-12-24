package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"testing"
)

func TestWebcamFrameHasMagicPrefix(t *testing.T) {
	jpeg := []byte{0xFF, 0xD8, 1, 2, 3}
	out := webcamFrame(jpeg)
	if !bytes.HasPrefix(out, webcamFrameMagic) {
		t.Fatalf("quadro de webcam sem o carimbo %q: %v", webcamFrameMagic, out[:4])
	}
	if !bytes.Equal(out[len(webcamFrameMagic):], jpeg) {
		t.Errorf("corpo do quadro alterado")
	}
	// O carimbo nunca pode começar como um JPEG (0xFF 0xD8), senão o painel
	// confundiria quadro de webcam com quadro de tela.
	if webcamFrameMagic[0] == 0xFF && webcamFrameMagic[1] == 0xD8 {
		t.Error("carimbo colide com o início de um JPEG")
	}
}

func TestWebcamStatusMessageIsJSON(t *testing.T) {
	for _, state := range []string{webcamStateOn, webcamStateOff, webcamStateInUse, webcamStateNoCamera, webcamStateError} {
		raw := webcamStatusMessage(state, "")
		var m map[string]string
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatalf("status %q não é JSON: %v", state, err)
		}
		if m["type"] != "webcam-status" {
			t.Errorf("type = %q, quer webcam-status", m["type"])
		}
		if m["state"] != state {
			t.Errorf("state = %q, quer %q", m["state"], state)
		}
	}
}

func TestWebcamStatusForError(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{nil, webcamStateOn},
		{errWebcamInUse, webcamStateInUse},
		{errNoWebcam, webcamStateNoCamera},
		{errors.New("qualquer outra falha"), webcamStateError},
	}
	for _, c := range cases {
		if got := webcamStateForError(c.err); got != c.want {
			t.Errorf("webcamStateForError(%v) = %q, quer %q", c.err, got, c.want)
		}
	}
}

func TestIsWebcamControl(t *testing.T) {
	for _, tp := range []string{"webcam-start", "webcam-stop"} {
		if !isWebcamControl(tp) {
			t.Errorf("%q devia ser controle de webcam", tp)
		}
	}
	for _, tp := range []string{"mousemove", "keydown", "lock-local-input", "clipboard-paste", ""} {
		if isWebcamControl(tp) {
			t.Errorf("%q NÃO é controle de webcam", tp)
		}
	}
}
