package main

import (
	"fmt"
	"runtime"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Controlador da webcam no Acesso Remoto. UMA câmera física por máquina, então
// UM capturer por processo companion — nunca dois opens ao mesmo tempo (dois
// opens do mesmo dispositivo quebram o stream do primeiro: o Media Foundation
// invalida/compartilha e o ReadSample seguinte falha, o que o painel via como
// "em uso por outro programa" sendo o próprio app o "outro"). Várias sessões ao
// vivo (dois operadores, uma reconexão que troca o sessionID, o double-mount do
// React em dev) compartilham o MESMO capturer: cada sessão é só mais um
// "writer" que recebe os quadros.

const webcamFPS = 10

// webcamFrameInterval é var (não const) só para o teste encurtar o intervalo.
var webcamFrameInterval = time.Second / webcamFPS

// webcamStopTimeout limita a espera do laço encerrar — uma câmera/driver travado
// em ReadSample (síncrono) não pode prender o teardown da sessão inteira.
const webcamStopTimeout = 3 * time.Second

// webcamMaxConsecutiveFailures: após tantas falhas seguidas de captura (~3s a
// 10fps), desiste e avisa, em vez de retransmitir "on" congelado.
const webcamMaxConsecutiveFailures = 30

// webcamKillReleaseDelay: espera entre encerrar o holder e reabrir a câmera — o
// SO não libera o dispositivo no mesmo instante do TerminateProcess. Var pra
// zerar em teste.
var webcamKillReleaseDelay = 600 * time.Millisecond

// webcamGenMu garante no máximo UM capturer vivo por vez: cada geração do laço
// (runGuarded) segura este mutex do antes-de-abrir até o depois-de-fechar, então
// uma nova geração só começa a abrir a câmera depois que a anterior a fechou de
// verdade. É a trava que elimina a auto-contenção de dois opens.
var webcamGenMu sync.Mutex

type webcamHub struct {
	mu      sync.Mutex
	writers map[string]frameWriter // sessionID -> conexão daquela sessão ao vivo
	running bool                   // há uma geração do laço viva (abrindo/capturando/fechando)
	state   string                 // último estado transmitido ("", "on", ou um estado de falha)
	done    chan struct{}          // fechado quando a geração atual termina
}

var webcamHubInst = &webcamHub{writers: map[string]frameWriter{}}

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

// applyWebcamKillHolder encerra o programa que está segurando a câmera e reabre
// a captura pra ESTA sessão. Chamado pelo comando "webcam-kill-holder" (só em
// Normal, ver dispatchSessionControlInput) a pedido do operador. Segurança: o
// agent RE-DETECTA o holder atual e mata só ele -- nunca um PID vindo do painel,
// então o comando nunca vira "matar qualquer processo".
func applyWebcamKillHolder(sessionID string, w frameWriter) {
	name, pid, exePath := cameraHolderFn()
	if pid == 0 {
		logWarn("companion: webcam-kill-holder sem processo identificável pra encerrar")
		writeWebcamStatusHolder(w, webcamStateInUse, "não identifiquei o programa que segura a câmera", name, 0)
		return
	}
	logInfo(fmt.Sprintf("companion: webcam-kill-holder encerrando %q (pid %d) a pedido do operador", name, pid))
	if err := killProcessFn(pid, exePath); err != nil {
		logWarn(fmt.Sprintf("companion: não consegui encerrar %q (pid %d): %v", name, pid, err))
		writeWebcamStatusHolder(w, webcamStateInUse, "não consegui encerrar "+name, name, pid)
		return
	}
	// Reabre a câmera pra esta sessão após um tempinho pro SO liberar o
	// dispositivo, sem bloquear o laço de input (o SO não libera no mesmo
	// instante do TerminateProcess).
	go func() {
		time.Sleep(webcamKillReleaseDelay)
		applyWebcamControl("webcam-start", sessionID, w)
	}()
}

func startWebcam(sessionID string, w frameWriter) {
	h := webcamHubInst
	h.mu.Lock()
	if companionSystemMode {
		// Companion SYSTEM roda na tela de login (sessão 0), sem usuário e sem
		// acesso útil à câmera. Solta o lock ANTES do write WS.
		h.mu.Unlock()
		writeWebcamStatus(w, webcamStateNoCamera, "")
		return
	}
	h.writers[sessionID] = w
	state := h.state
	launch := !h.running
	if launch {
		h.running = true
		h.done = make(chan struct{})
	}
	h.mu.Unlock()

	logInfo(fmt.Sprintf("companion: webcam-start sessão=%s (abre câmera=%v)", sessionID, launch))
	switch {
	case launch:
		go h.runGuarded()
	case state == webcamStateOn:
		// Câmera já está transmitindo — manda "on" a este writer novo pra UI
		// dele mostrar o visor; os quadros chegam pelo broadcast do laço.
		writeWebcamStatus(w, webcamStateOn, "")
	}
}

// stopWebcamForSession tira uma sessão da transmissão. Se era a última, o laço
// percebe no próximo tick, fecha a câmera e sinaliza done — esperamos (com teto)
// pra câmera estar fechada quando a função retorna (teardown da sessão ao vivo).
func stopWebcamForSession(sessionID string) {
	h := webcamHubInst
	h.mu.Lock()
	w, ok := h.writers[sessionID]
	if !ok {
		h.mu.Unlock()
		return
	}
	delete(h.writers, sessionID)
	empty := len(h.writers) == 0
	running := h.running
	done := h.done
	h.mu.Unlock()

	if w != nil {
		writeWebcamStatus(w, webcamStateOff, "") // "off" só pra quem saiu
	}
	if empty && running {
		select {
		case <-done:
		case <-time.After(webcamStopTimeout):
			logWarn(fmt.Sprintf("companion: webcam da sessão %s não encerrou em %s, seguindo", sessionID, webcamStopTimeout))
		}
	}
}

// runGuarded segura webcamGenMu por toda a vida de uma geração do laço, então
// duas gerações nunca têm a câmera aberta ao mesmo tempo.
func (h *webcamHub) runGuarded() {
	webcamGenMu.Lock()
	defer webcamGenMu.Unlock()
	// Um panic na captura (COM/Media Foundation via syscall em CaptureJPEG) não
	// pode derrubar o processo inteiro do agent na máquina -- recupera, loga e
	// reseta o hub via failEnd (running=false, fecha done, avisa writers). Mesma
	// convenção de goroutine longa já usada em liveHandoffTickOnce.
	defer func() {
		if r := recover(); r != nil {
			logWarn(fmt.Sprintf("companion: panic na webcam recuperado, geração encerrada: %v", r))
			h.failEnd(webcamStateError, "falha interna na captura", "", 0)
		}
	}()
	h.run()
}

func (h *webcamHub) run() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	capturer, err := newWebcamCapturerFn()
	if err != nil {
		logWarn(fmt.Sprintf("companion: webcam não abriu: %v", err))
		state := webcamStateForError(err)
		holder, pid := holderForState(state)
		h.failEnd(state, errDetail(err), holder, pid)
		return
	}
	logInfo("companion: webcam aberta")
	h.broadcast(webcamStateOn, "")

	ticker := time.NewTicker(webcamFrameInterval)
	defer ticker.Stop()
	failures := 0
	for {
		<-ticker.C
		h.mu.Lock()
		n := len(h.writers)
		h.mu.Unlock()
		if n == 0 {
			capturer.Close()
			logInfo("companion: webcam fechada (sem espectadores)")
			h.endGeneration()
			return
		}
		jpg, err := capturer.CaptureJPEG()
		if err != nil {
			failures++
			if failures == 1 {
				logWarn(fmt.Sprintf("companion: falha ao capturar webcam: %v", err))
			}
			if failures >= webcamMaxConsecutiveFailures {
				logWarn(fmt.Sprintf("companion: webcam falhou %d vezes seguidas, encerrando: %v", failures, err))
				capturer.Close()
				state := webcamStateForError(err)
				holder, pid := holderForState(state)
				h.failEnd(state, errDetail(err), holder, pid)
				return
			}
			continue
		}
		failures = 0
		h.sendFrame(webcamFrame(jpg))
	}
}

// broadcast fixa o estado atual e manda a status a todos os writers inscritos.
func (h *webcamHub) broadcast(state, detail string) {
	h.mu.Lock()
	h.state = state
	ws := make([]frameWriter, 0, len(h.writers))
	for _, w := range h.writers {
		ws = append(ws, w)
	}
	h.mu.Unlock()
	for _, w := range ws {
		writeWebcamStatus(w, state, detail)
	}
}

// sendFrame manda o quadro a cada writer; um writer cuja escrita falha (conexão
// morta) é removido. Não serializa writers lentos entre si além da escrita em si.
func (h *webcamHub) sendFrame(frame []byte) {
	h.mu.Lock()
	type wr struct {
		id string
		w  frameWriter
	}
	ws := make([]wr, 0, len(h.writers))
	for id, w := range h.writers {
		ws = append(ws, wr{id, w})
	}
	h.mu.Unlock()

	deadline := time.Now().Add(liveSessionWriteTimeout)
	var dead []string
	for _, e := range ws {
		if err := e.w.WriteMessageWithDeadline(websocket.BinaryMessage, frame, deadline); err != nil {
			dead = append(dead, e.id)
		}
	}
	if len(dead) == 0 {
		return
	}
	h.mu.Lock()
	for _, id := range dead {
		delete(h.writers, id)
	}
	h.mu.Unlock()
}

// endGeneration encerra uma geração que parou LIMPA (sem espectadores). Se alguém
// entrou enquanto a câmera fechava, reabre (nova geração espera webcamGenMu, que
// esta ainda segura, então sem sobreposição). A câmera JÁ foi fechada pelo laço.
func (h *webcamHub) endGeneration() {
	h.mu.Lock()
	done := h.done
	if len(h.writers) > 0 {
		h.done = make(chan struct{})
		h.mu.Unlock()
		close(done)
		go h.runGuarded()
		return
	}
	h.running = false
	h.state = ""
	h.mu.Unlock()
	close(done)
}

// failEnd encerra uma geração que FALHOU (não abriu, ou falhou em sequência).
// Avisa os writers, limpa tudo e NÃO reabre — um webcam-start futuro reabre do
// zero. A câmera já foi fechada (ou nunca abriu) antes de chamar.
func (h *webcamHub) failEnd(state, detail, holder string, holderPid uint32) {
	// Snapshot e limpeza no MESMO lock (antes era broadcast -> solta -> re-trava
	// pra limpar): fecha a corrida de writer perdido em que um startWebcam entrava
	// na janela, lia running==true, registrava o writer e era zerado sem status.
	// Agora um writer que entra DEPOIS deste lock vê running=false e abre uma
	// geração nova em vez de ficar órfão.
	h.mu.Lock()
	done := h.done
	writers := h.writers
	h.writers = map[string]frameWriter{}
	h.running = false
	h.state = ""
	h.mu.Unlock()
	close(done)
	for _, w := range writers {
		writeWebcamStatusHolder(w, state, detail, holder, holderPid)
	}
}

// holderForState busca quem segura a câmera, mas só quando o estado é "em uso"
// (nos demais não há holder a reportar nem detecção a pagar).
func holderForState(state string) (holder string, holderPid uint32) {
	if state == webcamStateInUse {
		h, p, _ := cameraHolderFn()
		return h, p
	}
	return "", 0
}

func writeWebcamStatus(w frameWriter, state, detail string) {
	writeWebcamStatusHolder(w, state, detail, "", 0)
}

func writeWebcamStatusHolder(w frameWriter, state, detail, holder string, holderPid uint32) {
	deadline := time.Now().Add(liveSessionWriteTimeout)
	_ = w.WriteMessageWithDeadline(websocket.TextMessage, webcamStatusMessageHolder(state, detail, holder, holderPid), deadline)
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
