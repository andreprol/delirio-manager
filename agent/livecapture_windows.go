package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// livecapture_windows.go -- uma captura de tela por processo, dividida entre
// todas as sessões ao vivo dele e o print avulso (captureOneScreenshotJPEG).
//
// Até 23/12/2026 cada sessão criava a própria captura. O Windows só entrega
// uma duplicação DXGI por processo: a 2ª recebia E_INVALIDARG e caía no GDI,
// que devolve preto na tela de bloqueio. Bastava sobrar uma sessão antiga pra
// próxima abrir preta ou não conforme a ordem -- a tela preta "às vezes" da
// DANIELA-ESC. Aqui a captura nasce com a 1ª sessão, morre com a última e é
// refeita sozinha quando só devolve preto ou só falha.

// var, não const, só pros testes encurtarem.
var (
	// captureUnhealthyAfter: quanto tempo de imagem toda preta (ou só falha)
	// até refazer a captura, e de novo até avisar o painel.
	captureUnhealthyAfter = 3 * time.Second
	captureRestartDelay   = 2 * time.Second
	// captureStatusRepeat: o servidor descarta mensagem quando o painel está
	// reconectando, então o aviso de problema é repetido enquanto durar.
	captureStatusRepeat = 5 * time.Second
	// captureStopWait: espera pela captura anterior fechar. Com teto pra um
	// driver travado não prender o Acesso Remoto pra sempre.
	captureStopWait = 10 * time.Second
	// captureStaleAfter: sem quadro novo por esse tempo a captura está presa no
	// driver. Criar o monitor virtual (IDD) pode passar disso: o aviso some
	// sozinho quando a imagem chega.
	captureStaleAfter = 5 * time.Second
)

var (
	errCaptureStarting = errors.New("captura ainda iniciando")
	errCaptureStale    = errors.New("captura presa: sem quadro novo")
)

// Estados que vão pro painel (mensagem "capture-status").
const (
	captureOK      = "ok"
	captureBlack   = "black"
	captureFailing = "failing"
)

type captureResult struct {
	ready bool // já houve pelo menos uma tentativa
	at    time.Time
	data  []byte
	err   error
	state string // captureOK, captureBlack ou captureFailing
}

// captureRun: uma vida da captura, da 1ª sessão entrar à última sair.
type captureRun struct {
	sessionZero bool
	stop, done  chan struct{}
	mu          sync.Mutex
	last        captureResult

	// Só a goroutine de loop usa. Ficam aqui, e não em captureUntilStop, pra
	// panic repetido também virar aviso.
	health  captureHealth
	backoff capturerRecreateBackoff
}

type sharedCapture struct {
	sessionZero bool
	mu          sync.Mutex
	clients     int
	run         *captureRun
}

// sharedCaptures: por modo. Na prática cada processo só usa um (companion do
// usuário = false, companion SYSTEM = true).
var sharedCaptures = map[bool]*sharedCapture{
	false: {sessionZero: false},
	true:  {sessionZero: true},
}

// sharedCaptureClient: a captura vista por quem entrou nela.
type sharedCaptureClient struct {
	source *sharedCapture
	run    *captureRun
	once   sync.Once
}

func joinSharedCapture(sessionZero bool) *sharedCaptureClient {
	s := sharedCaptures[sessionZero]
	s.mu.Lock()
	defer s.mu.Unlock()
	s.clients++
	if s.clients == 1 {
		var previous <-chan struct{}
		if s.run != nil {
			previous = s.run.done
		}
		run := &captureRun{
			sessionZero: sessionZero, stop: make(chan struct{}), done: make(chan struct{}),
			last: captureResult{at: time.Now()}, health: captureHealth{state: captureOK},
		}
		s.run = run
		safeGo("liveCapture", func() { run.loop(previous) })
	}
	return &sharedCaptureClient{source: s, run: s.run}
}

// Close sai da captura; a última sessão espera ela fechar de verdade.
func (c *sharedCaptureClient) Close() {
	c.once.Do(func() {
		c.source.mu.Lock()
		c.source.clients--
		last := c.source.clients == 0
		if last {
			close(c.run.stop)
		}
		c.source.mu.Unlock()
		if last {
			waitCaptureDone(c.run.done)
		}
	})
}

func waitCaptureDone(done <-chan struct{}) {
	select {
	case <-done:
	case <-time.After(captureStopWait):
		logWarn(fmt.Sprintf("captura: a anterior não fechou em %s -- seguindo sem esperar", captureStopWait))
	}
}

// latest devolve o último resultado, ou falha se ele envelheceu: reenviar o
// quadro velho deixaria a tela congelada parecendo ao vivo.
func (c *sharedCaptureClient) latest() captureResult {
	c.run.mu.Lock()
	defer c.run.mu.Unlock()
	if last := c.run.last; time.Since(last.at) <= captureStaleAfter {
		return last
	}
	return captureResult{ready: true, at: c.run.last.at, err: errCaptureStale, state: captureFailing}
}

func (r *captureRun) publish(data []byte, err error) {
	result := captureResult{ready: true, at: time.Now(), data: data, err: err, state: r.health.state}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.last = result
}

// loop roda numa goroutine só dela: DXGI/D3D11 exigem a mesma thread do SO do
// começo ao fim (ver newDXGIScreenCapturer).
func (r *captureRun) loop(previous <-chan struct{}) {
	defer close(r.done)
	if previous != nil {
		waitCaptureDone(previous)
	}
	for !stopRequested(r.stop) {
		if r.captureUntilStop() || !waitOrStop(r.stop, captureRestartDelay) {
			return
		}
	}
}

// captureUntilStop devolve false se um panic (driver) interrompeu a captura.
func (r *captureRun) captureUntilStop() (stopped bool) {
	var capturer screenCapturer
	defer func() {
		if capturer != nil {
			capturer.Close()
		}
	}()
	defer func() {
		if p := recover(); p != nil {
			logError(fmt.Sprintf("captura: panic: %v -- recomeçando em %s", p, captureRestartDelay))
			err := fmt.Errorf("captura interrompida: %v", p)
			r.health.interrupted(time.Now(), err)
			r.publish(nil, err)
		}
	}()

	ticker := time.NewTicker(time.Duration(liveSessionFrameIntervalMs()) * time.Millisecond)
	defer ticker.Stop()
	for {
		streak := r.backoff.streak
		capturer = ensureLiveSessionCapturer(capturer, r.sessionZero, r.health.stuck(time.Now()), &r.backoff)
		if r.backoff.streak != streak {
			r.health.recreated(time.Now())
		}
		data, err := capturer.CaptureJPEG(defaultJPEGQuality)
		if r.health.observe(time.Now(), data, err) {
			r.backoff.reset()
		}
		r.publish(data, err)

		select {
		case <-r.stop:
			return true
		case <-ticker.C:
		}
	}
}

// captureHealth: imagem toda preta, ou só falha, por captureUnhealthyAfter
// pede captura nova; se a nova continuar assim, vira aviso pro painel até a
// imagem voltar.
type captureHealth struct {
	badSince time.Time
	retried  bool
	state    string
	problem  string // último problema visto, ainda sem aviso
	lastErr  error

	// Último quadro avaliado: tela parada se repete byte a byte, e comparar
	// custa muito menos que decodificar.
	frame      []byte
	frameBlack bool
}

func (h *captureHealth) stuck(now time.Time) bool {
	return !h.badSince.IsZero() && now.Sub(h.badSince) >= captureUnhealthyAfter
}

func (h *captureHealth) recreated(now time.Time) {
	if h.badSince.IsZero() {
		return // troca de desktop com imagem boa
	}
	h.warnIfPersistent(now)
	h.badSince, h.retried = now, true
}

// interrupted: um panic derrubou a captura, que vai ser refeita.
func (h *captureHealth) interrupted(now time.Time, err error) {
	h.observe(now, nil, err)
	h.retried = true
}

func (h *captureHealth) warnIfPersistent(now time.Time) {
	if h.state != captureOK || !h.retried || !h.stuck(now) {
		return
	}
	h.state = h.problem
	logWarn(fmt.Sprintf("captura: continua sem imagem depois de refeita (%s, motivo %s, último erro %v)", h.problem, captureProblemReasonFn(), h.lastErr))
}

// observe devolve true quando o quadro é bom.
func (h *captureHealth) observe(now time.Time, data []byte, err error) bool {
	problem := h.frameProblem(data, err)
	if problem == "" {
		if h.state != captureOK {
			logInfo("captura: imagem voltou ao normal")
		}
		*h = captureHealth{state: captureOK, frame: h.frame, frameBlack: h.frameBlack}
		return true
	}
	h.problem, h.lastErr = problem, err
	if h.badSince.IsZero() {
		h.badSince = now
	}
	h.warnIfPersistent(now)
	return false
}

func (h *captureHealth) frameProblem(data []byte, err error) string {
	if err != nil {
		return captureFailing
	}
	if h.frame == nil || !bytes.Equal(data, h.frame) {
		h.frame, h.frameBlack = data, frameIsBlack(data)
	}
	if h.frameBlack {
		return captureBlack
	}
	return ""
}

// blackLumaMax: tolerância pra arredondamento do JPEG.
const blackLumaMax = 8

// frameIsBlack: a imagem INTEIRA é preta? Só decodifica quando o arquivo é
// pequeno a ponto de ser uma cor só (~32 bits por bloco de 16x16), então tela
// normal não paga nada além de ler o cabeçalho.
func frameIsBlack(data []byte) bool {
	size, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil || len(data) > size.Width*size.Height/48+2048 {
		return false
	}
	img, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		return false
	}
	ycc, ok := img.(*image.YCbCr)
	if !ok {
		return false
	}
	for y := 0; y < size.Height; y++ {
		for _, luma := range ycc.Y[y*ycc.YStride : y*ycc.YStride+size.Width] {
			if luma > blackLumaMax {
				return false
			}
		}
	}
	return true
}

// captureProblemReasonFn: indireção testável de captureProblemReason.
var captureProblemReasonFn = captureProblemReason

// captureProblemReason: por que não há imagem, pelo estado da sessão do
// Windows deste processo. O painel traduz (LiveSessionWindow.jsx).
func captureProblemReason() string {
	if companionSystemMode {
		return "login-screen"
	}
	sid, ok := ownSessionID()
	if !ok {
		return "unknown"
	}
	if ownSessionLockedFn() {
		return "locked"
	}
	return sessionProblemReason(sid)
}

func sessionProblemReason(sid uint32) string {
	if sessions, err := enumerateSessionsFn(); err == nil {
		for _, s := range sessions {
			if s.ID == sid && s.State == wtsStateDisconnected {
				return "disconnected"
			}
		}
	}
	if console, err := consoleSessionIDFn(); err == nil && console != sid {
		return "remote-desktop"
	}
	return "unknown"
}

type captureStatusMsg struct {
	Type   string `json:"type"` // "capture-status"
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
}

// captureStatusSender manda o estado da captura quando ele muda e o repete
// enquanto houver problema, sempre com o motivo do momento: o usuário pode
// minimizar a Área de Trabalho Remota e depois fechá-la.
type captureStatusSender struct {
	last string
	at   time.Time
}

func (s *captureStatusSender) send(w frameWriter, state string, now time.Time) {
	if state == s.last && (state == captureOK || now.Sub(s.at) < captureStatusRepeat) {
		return
	}
	s.last, s.at = state, now
	msg := captureStatusMsg{Type: "capture-status", State: state}
	if state != captureOK {
		msg.Reason = captureProblemReasonFn()
	}
	b, err := json.Marshal(msg)
	if err != nil {
		return
	}
	// Falha de escrita: o próximo quadro falha também e encerra a conexão.
	if err := w.WriteMessageWithDeadline(websocket.TextMessage, b, now.Add(liveSessionWriteTimeout)); err != nil {
		logWarn(fmt.Sprintf("companion: falha ao mandar capture-status: %v", err))
	}
}

// liveSessionView: o que uma sessão mantém entre um quadro e outro.
type liveSessionView struct {
	capture  *sharedCaptureClient
	failures int
	status   captureStatusSender
}

func (v *liveSessionView) close() {
	if v.capture != nil {
		v.capture.Close()
	}
}

// sendNext manda o quadro atual; false = conexão morta.
func (v *liveSessionView) sendNext(w frameWriter, sessionID string, sessionZero bool) bool {
	if v.capture == nil {
		v.capture = joinSharedCapture(sessionZero)
	}
	current := v.capture.latest()
	if !current.ready {
		return true
	}
	v.status.send(w, current.state, time.Now())
	return sendLiveSessionFrame(w, sessionID, current.data, current.err, &v.failures)
}
