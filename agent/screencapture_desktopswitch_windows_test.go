package main

import (
	"errors"
	"testing"
	"time"
)

func mockActiveDesktopName(t *testing.T, name string, err error) *string {
	t.Helper()
	orig := activeDesktopNameFn
	t.Cleanup(func() { activeDesktopNameFn = orig })
	current := &name
	activeDesktopNameFn = func() (string, error) { return *current, err }
	return current
}

func TestDesktopSwitchedFrom(t *testing.T) {
	tests := []struct {
		name      string
		builtOn   string
		activeNow string
		readErr   error
		want      bool
	}{
		{"mesma desktop", "Winlogon", "Winlogon", nil, false},
		{"login trocou pra Default", "Winlogon", "Default", nil, true},
		{"nome nao lido na construcao nunca recria", "", "Default", nil, false},
		{"erro ao ler o nome agora mantem o capturer", "Winlogon", "", errors.New("acesso negado"), false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			mockActiveDesktopName(t, tt.activeNow, tt.readErr)
			dxgi := &sessionZeroDXGIScreenCapturer{att: &threadDesktopAttachment{name: tt.builtOn}}
			if got := dxgi.NeedsRecreate(); got != tt.want {
				t.Errorf("DXGI NeedsRecreate() = %v, want %v", got, tt.want)
			}
			gdi := sessionZeroScreenCapturer{desktopName: tt.builtOn}
			if got := gdi.NeedsRecreate(); got != tt.want {
				t.Errorf("GDI NeedsRecreate() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestSessionZeroDXGIRecreatesAfterConsecutiveFailures(t *testing.T) {
	mockActiveDesktopName(t, "Winlogon", nil)
	failing := true
	fake := &fakeDXGICapturer{w: 1, h: 1, captureFn: func(int) ([]byte, error) {
		if failing {
			return nil, errors.New("ACCESS_LOST")
		}
		return []byte{1}, nil
	}}
	c := &sessionZeroDXGIScreenCapturer{att: &threadDesktopAttachment{name: "Winlogon"}, dxgi: fake}

	for i := 0; i < sessionZeroRecreateAfterFailures-1; i++ {
		_, _ = c.CaptureJPEG(80)
	}
	if c.NeedsRecreate() {
		t.Fatalf("NeedsRecreate antes de %d falhas", sessionZeroRecreateAfterFailures)
	}
	_, _ = c.CaptureJPEG(80)
	if !c.NeedsRecreate() {
		t.Fatalf("NeedsRecreate = false depois de %d falhas seguidas", sessionZeroRecreateAfterFailures)
	}
	failing = false
	_, _ = c.CaptureJPEG(80)
	if c.NeedsRecreate() {
		t.Error("um frame bom deveria zerar o contador de falhas")
	}
}

func TestNewSessionZeroDXGIScreenCapturerRecordsAttachedDesktopName(t *testing.T) {
	sessionZeroDXGITestMocks(t)
	desktopNameOfFn = func(h uintptr) (string, error) {
		if h != 0xD35 {
			t.Errorf("nome lido do handle %x, want o handle anexado 0xD35", h)
		}
		return "Winlogon", nil
	}

	c, err := newSessionZeroDXGIScreenCapturer()
	if err != nil {
		t.Fatalf("erro inesperado: %v", err)
	}
	if got := c.(*sessionZeroDXGIScreenCapturer).att.name; got != "Winlogon" {
		t.Errorf("nome gravado = %q, want Winlogon", got)
	}
	c.Close()
	c.Close() // idempotente
}

type desktopBoundFake struct {
	changed  bool // pede captura nova (falhas seguidas)
	switched bool // a desktop ativa é outra
	closed   bool
}

func (f *desktopBoundFake) CaptureJPEG(int) ([]byte, error) { return []byte{1}, nil }
func (f *desktopBoundFake) Bounds() (int, int)              { return 1, 1 }
func (f *desktopBoundFake) Close()                          { f.closed = true }
func (f *desktopBoundFake) NeedsRecreate() bool             { return f.changed || f.switched }
func (f *desktopBoundFake) DesktopSwitched() bool           { return f.switched }

func TestEnsureLiveSessionCapturer(t *testing.T) {
	orig := selectLiveSessionCapturerFn
	t.Cleanup(func() { selectLiveSessionCapturerFn = orig })
	fresh := &desktopBoundFake{}
	created := 0
	selectLiveSessionCapturerFn = func(bool) (screenCapturer, string) {
		created++
		return fresh, "fake"
	}

	t.Run("nil cria", func(t *testing.T) {
		created = 0
		if got := ensureLiveSessionCapturer(nil, true, false, &capturerRecreateBackoff{}); got != fresh || created != 1 {
			t.Errorf("got=%v created=%d, want fresh e 1 criacao", got, created)
		}
	})
	t.Run("capturer sem desktop fixa e mantido", func(t *testing.T) {
		created = 0
		var c screenCapturer = countingCapturer{}
		if got := ensureLiveSessionCapturer(c, false, false, &capturerRecreateBackoff{}); got != c || created != 0 {
			t.Errorf("got=%v created=%d, want o mesmo sem criar", got, created)
		}
	})
	t.Run("desktop igual mantem", func(t *testing.T) {
		created = 0
		old := &desktopBoundFake{}
		if got := ensureLiveSessionCapturer(old, true, false, &capturerRecreateBackoff{}); got != old || created != 0 || old.closed {
			t.Errorf("got=%v created=%d closed=%v, want o mesmo, sem criar nem fechar", got, created, old.closed)
		}
	})
	t.Run("imagem que não presta recria até capturer sem desktop fixa", func(t *testing.T) {
		created = 0
		if got := ensureLiveSessionCapturer(countingCapturer{}, false, true, &capturerRecreateBackoff{}); got != fresh || created != 1 {
			t.Errorf("got=%v created=%d, want novo e 1 criacao", got, created)
		}
	})
	t.Run("desktop mudou fecha e recria", func(t *testing.T) {
		created = 0
		old := &desktopBoundFake{changed: true}
		if got := ensureLiveSessionCapturer(old, true, false, &capturerRecreateBackoff{}); got != fresh || created != 1 || !old.closed {
			t.Errorf("got=%v created=%d closed=%v, want novo, 1 criacao e antigo fechado", got, created, old.closed)
		}
	})
}

func TestEnsureLiveSessionCapturerBackoff(t *testing.T) {
	orig := selectLiveSessionCapturerFn
	t.Cleanup(func() { selectLiveSessionCapturerFn = orig })
	created := 0
	selectLiveSessionCapturerFn = func(bool) (screenCapturer, string) {
		created++
		return &desktopBoundFake{changed: true}, "fake"
	}
	var b capturerRecreateBackoff
	var c screenCapturer = &desktopBoundFake{changed: true}

	c = ensureLiveSessionCapturer(c, true, false, &b)
	if created != 1 {
		t.Fatalf("1a recriacao deveria ser imediata, created=%d", created)
	}
	c = ensureLiveSessionCapturer(c, true, false, &b)
	if created != 1 {
		t.Fatalf("2a recriacao seguida deveria esperar o backoff, created=%d", created)
	}
	b.next = b.next.Add(-capturerRecreateBaseDelay)
	_ = ensureLiveSessionCapturer(c, true, false, &b)
	if created != 2 {
		t.Fatalf("depois do backoff deveria recriar, created=%d", created)
	}
	b.reset()
	if !b.ready(time.Now()) || b.streak != 0 {
		t.Errorf("reset deveria liberar e zerar a sequencia: %+v", b)
	}
}

// Tela preta por um tempo e então alguém entra no Windows: a imagem nova não
// pode esperar a folga acumulada.
func TestDesktopSwitchIgnoresBackoff(t *testing.T) {
	orig := selectLiveSessionCapturerFn
	t.Cleanup(func() { selectLiveSessionCapturerFn = orig })
	created := 0
	selectLiveSessionCapturerFn = func(bool) (screenCapturer, string) {
		created++
		return &desktopBoundFake{switched: true}, "fake"
	}
	b := capturerRecreateBackoff{streak: 5, next: time.Now().Add(time.Minute)}
	c := ensureLiveSessionCapturer(&desktopBoundFake{switched: true}, true, false, &b)
	if created != 1 {
		t.Fatalf("troca de desktop esperou a folga, created=%d", created)
	}
	_ = ensureLiveSessionCapturer(c, true, false, &b)
	if created != 1 {
		t.Errorf("trocas seguidas sem intervalo, created=%d", created)
	}
}

func TestCapturerRecreateBackoffCap(t *testing.T) {
	for sessionZero, want := range map[bool]time.Duration{
		false: capturerRecreateMaxDelay,
		true:  capturerRecreateMaxDelaySessionZero,
	} {
		var b capturerRecreateBackoff
		now := time.Now()
		for i := 0; i < 20; i++ {
			b.recreated(now, sessionZero)
		}
		if got := b.next.Sub(now); got != want {
			t.Errorf("sessionZero=%v: delay = %s, want teto %s", sessionZero, got, want)
		}
	}
}

func TestBackendLogger(t *testing.T) {
	l := backendLogger{limiter: warnLimiter{every: time.Minute}}
	t0 := time.Date(2026, 12, 23, 19, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		after   time.Duration
		backend string
		want    bool
	}{
		{0, "dxgi", true}, {4 * time.Second, "dxgi", false}, {5 * time.Second, "gdi", true}, {2 * time.Minute, "gdi", true},
	} {
		if got := l.log(t0.Add(c.after), c.backend); got != c.want {
			t.Errorf("%s em %s: registrou=%v, want %v", c.backend, c.after, got, c.want)
		}
	}
}

func TestSessionZeroGDIRetriesDXGIOnWinlogon(t *testing.T) {
	mockActiveDesktopName(t, "Winlogon", nil)
	fresh := sessionZeroScreenCapturer{desktopName: "Winlogon", createdAt: time.Now()}
	if fresh.NeedsRecreate() {
		t.Error("GDI recem-criado na Winlogon nao deveria recriar antes de gdiRetryDXGIAfter")
	}
	old := sessionZeroScreenCapturer{desktopName: "Winlogon", createdAt: time.Now().Add(-gdiRetryDXGIAfter - time.Second)}
	if !old.NeedsRecreate() {
		t.Error("GDI na Winlogon ha mais de gdiRetryDXGIAfter deveria tentar DXGI de novo")
	}
	mockActiveDesktopName(t, "Default", nil)
	onDefault := sessionZeroScreenCapturer{desktopName: "Default", createdAt: time.Now().Add(-time.Hour)}
	if onDefault.NeedsRecreate() {
		t.Error("GDI na Default (captura normal) nao deveria recriar periodicamente")
	}
}
