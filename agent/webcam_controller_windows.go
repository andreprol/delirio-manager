package main

import (
	"fmt"
	"runtime"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Controlador da webcam por sessão ao vivo. Estado por sessionID (mesmo padrão
// do lock de input), para o laço de captura ser iniciado/parado de fora e
// limpo quando a sessão cai. Cada sessão tem no máximo uma câmera aberta.

const webcamFPS = 10

// webcamFrameInterval é var (não const) só para o teste encurtar o intervalo.
var webcamFrameInterval = time.Second / webcamFPS

// webcamStopTimeout limita a espera do laço encerrar no stop — uma câmera/driver
// travado em ReadSample (síncrono) não pode prender o teardown da sessão inteira.
const webcamStopTimeout = 3 * time.Second

// webcamMaxConsecutiveFailures: após tantas falhas seguidas de captura (~3s a
// 10fps), desiste — câmera desconectada no meio não deve retransmitir "on" com
// o último quadro para sempre; avisa o painel e encerra o laço.
const webcamMaxConsecutiveFailures = 30

type webcamSession struct {
	stop chan struct{}
	done chan struct{}
}

var (
	webcamMu       sync.Mutex
	webcamSessions = map[string]*webcamSession{}
)

// applyWebcamControl liga/desliga a webcam. Chamado por handleLiveSessionInput
// FORA da trava de modo Normal (ver isWebcamControl) — os dois únicos comandos
// aceitos também em Shadow.
func applyWebcamControl(msgType, sessionID string, w frameWriter) {
	switch msgType {
	case "webcam-start":
		startWebcam(sessionID, w)
	case "webcam-stop":
		stopWebcamForSession(sessionID)
	}
}

func startWebcam(sessionID string, w frameWriter) {
	webcamMu.Lock()
	if _, ok := webcamSessions[sessionID]; ok {
		webcamMu.Unlock()
		return // já ligada nesta sessão — idempotente
	}
	if companionSystemMode {
		// Companion SYSTEM roda na tela de login (sessão 0), sem usuário e sem
		// acesso útil à câmera — não faz sentido ver webcam ali. Solta o lock
		// ANTES do write WS (I/O de rede não deve serializar outras sessões).
		webcamMu.Unlock()
		writeWebcamStatus(w, webcamStateNoCamera, "")
		return
	}
	s := &webcamSession{stop: make(chan struct{}), done: make(chan struct{})}
	webcamSessions[sessionID] = s
	webcamMu.Unlock()
	// A câmera é aberta DENTRO do laço (runWebcamLoop) para abrir, capturar e
	// fechar na mesma thread travada — objetos COM do Media Foundation não
	// gostam de migrar de thread, e goroutines migram.
	go runWebcamLoop(sessionID, w, s)
}

// stopWebcamForSession desliga a webcam da sessão (comando do operador ou fim
// da sessão). Seguro chamar sem webcam ligada. Espera o laço encerrar (com teto)
// para a câmera estar fechada quando a função retorna.
func stopWebcamForSession(sessionID string) {
	webcamMu.Lock()
	s := webcamSessions[sessionID]
	delete(webcamSessions, sessionID)
	webcamMu.Unlock()
	if s == nil {
		return
	}
	close(s.stop)
	select {
	case <-s.done:
	case <-time.After(webcamStopTimeout):
		// Laço preso (ex.: ReadSample travado num driver USB ruim) — não prende
		// o teardown da sessão inteira. A goroutine termina sozinha depois.
		logWarn(fmt.Sprintf("companion: webcam da sessão %s não encerrou em %s, seguindo", sessionID, webcamStopTimeout))
	}
}

// removeWebcamSession tira a sessão do mapa, mas só se ainda for a mesma (guarda
// contra remover uma sessão nova com o mesmo id).
func removeWebcamSession(sessionID string, s *webcamSession) {
	webcamMu.Lock()
	if webcamSessions[sessionID] == s {
		delete(webcamSessions, sessionID)
	}
	webcamMu.Unlock()
}

func runWebcamLoop(sessionID string, w frameWriter, s *webcamSession) {
	// COM do Media Foundation preso a uma thread só, por toda a vida da câmera.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer close(s.done)

	capturer, err := newWebcamCapturerFn()
	if err != nil {
		// Abrir falhou (em uso / sem câmera / outro): tira a sessão do registro
		// ANTES de avisar, para o painel ver o estado final e nenhuma sessão órfã
		// ficar com câmera que não abriu.
		removeWebcamSession(sessionID, s)
		writeWebcamStatus(w, webcamStateForError(err), errDetail(err))
		return
	}
	defer capturer.Close()
	writeWebcamStatus(w, webcamStateOn, "")

	ticker := time.NewTicker(webcamFrameInterval)
	defer ticker.Stop()
	failures := 0
	for {
		select {
		case <-s.stop:
			writeWebcamStatus(w, webcamStateOff, "")
			return
		case <-ticker.C:
			jpeg, err := capturer.CaptureJPEG()
			if err != nil {
				failures++
				if failures == 1 {
					logWarn(fmt.Sprintf("companion: falha ao capturar webcam: %v", err))
				}
				if failures >= webcamMaxConsecutiveFailures {
					// Câmera sumiu no meio — avisa e encerra, em vez de ficar
					// preso em "on" com o último quadro congelado no painel.
					logWarn(fmt.Sprintf("companion: webcam falhou %d vezes seguidas, encerrando (sessão %s): %v", failures, sessionID, err))
					removeWebcamSession(sessionID, s)
					writeWebcamStatus(w, webcamStateForError(err), errDetail(err))
					return
				}
				continue
			}
			failures = 0
			deadline := time.Now().Add(liveSessionWriteTimeout)
			if err := w.WriteMessageWithDeadline(websocket.BinaryMessage, webcamFrame(jpeg), deadline); err != nil {
				// Conexão provavelmente morta — para o laço e tira a sessão do
				// registro (senão um novo webcam-start viraria no-op até o stop).
				logWarn(fmt.Sprintf("companion: falha ao enviar quadro de webcam: %v", err))
				removeWebcamSession(sessionID, s)
				return
			}
		}
	}
}

func writeWebcamStatus(w frameWriter, state, detail string) {
	deadline := time.Now().Add(liveSessionWriteTimeout)
	_ = w.WriteMessageWithDeadline(websocket.TextMessage, webcamStatusMessage(state, detail), deadline)
}

// errDetail devolve o texto do erro só para os estados "error"/genéricos — os
// erros conhecidos (em uso / sem câmera) o painel já traduz pelo state.
func errDetail(err error) string {
	switch webcamStateForError(err) {
	case webcamStateInUse, webcamStateNoCamera:
		return ""
	default:
		if err == nil {
			return ""
		}
		return err.Error()
	}
}
