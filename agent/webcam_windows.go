package main

import (
	"encoding/json"
	"errors"
	"strconv"
)

// Webcam no Acesso Remoto: o operador pede "ver webcam" e o companion captura
// a câmera da máquina e manda os quadros pela MESMA conexão WS da sessão ao
// vivo. Para não mexer no quadro de TELA (que vai como JPEG binário cru e é o
// caminho crítico já validado na frota), o quadro de webcam leva um carimbo
// de 4 bytes na frente — o painel separa um do outro pelo carimbo, sem tocar
// no formato do quadro de tela.
var webcamFrameMagic = []byte("WCAM")

// webcamFrame embrulha um JPEG de webcam com o carimbo. O carimbo ("WCAM",
// 0x57 0x43 0x41 0x4D) nunca começa como um JPEG (0xFF 0xD8), então não há
// como o painel confundir os dois.
func webcamFrame(jpeg []byte) []byte {
	out := make([]byte, 0, len(webcamFrameMagic)+len(jpeg))
	out = append(out, webcamFrameMagic...)
	return append(out, jpeg...)
}

// Estados reportados ao painel (mensagem de controle "webcam-status").
const (
	webcamStateOn       = "on"        // capturando
	webcamStateOff      = "off"       // desligada pelo operador / fim da sessão
	webcamStateInUse    = "in-use"    // câmera aberta por outro programa
	webcamStateNoCamera = "no-camera" // nenhuma webcam na máquina
	webcamStateError    = "error"     // qualquer outra falha
)

// Erros de abertura da câmera — distinguem "em uso" e "sem câmera" dos demais,
// porque o Windows não oferece uma consulta limpa de "ocupada": a captura real
// tenta abrir o dispositivo e mapeia a falha para um destes.
var (
	errNoWebcam    = errors.New("nenhuma webcam encontrada")
	errWebcamInUse = errors.New("webcam em uso por outro programa")
)

// webcamStateForError traduz o erro de abertura no estado mostrado ao painel.
func webcamStateForError(err error) string {
	switch {
	case err == nil:
		return webcamStateOn
	case errors.Is(err, errWebcamInUse):
		return webcamStateInUse
	case errors.Is(err, errNoWebcam):
		return webcamStateNoCamera
	default:
		return webcamStateError
	}
}

// webcamStatusMessage monta a mensagem de controle (texto JSON) enviada ao
// painel. detail é opcional (texto livre de diagnóstico, nunca segredo).
func webcamStatusMessage(state, detail string) []byte {
	return webcamStatusMessageHolder(state, detail, "", 0)
}

// webcamStatusMessageHolder é webcamStatusMessage com o programa que segura a
// câmera: holder (nome mostrado ao operador) e holderPid (0 = sem processo
// rastreável, o painel não oferece encerrar). Usado só no estado "in-use".
func webcamStatusMessageHolder(state, detail, holder string, holderPid uint32) []byte {
	m := map[string]string{"type": "webcam-status", "state": state}
	if detail != "" {
		m["detail"] = detail
	}
	if holder != "" {
		m["holder"] = holder
	}
	if holderPid != 0 {
		m["holderPid"] = strconv.FormatUint(uint64(holderPid), 10)
	}
	raw, _ := json.Marshal(m)
	return raw
}

// isWebcamControl diz se o tipo de mensagem liga/desliga a webcam. Esses dois
// tipos são os ÚNICOS comandos do painel que o companion aceita também em
// Shadow (ver handleLiveSessionInput) — observar a câmera combina com o modo
// só-ver; teclado e mouse seguem bloqueados fora do Normal.
func isWebcamControl(msgType string) bool {
	return msgType == "webcam-start" || msgType == "webcam-stop"
}

// webcamCapturer é a captura de câmera em si — isolada atrás de interface para
// a parte nativa (Media Foundation) ficar separada do resto e ser mockável em
// teste, mesmo padrão de screenCapturer.
type webcamCapturer interface {
	CaptureJPEG() ([]byte, error)
	Close()
}

// newWebcamCapturerFn abre a câmera padrão. É var para teste e para a
// implementação nativa (webcam_capture_windows.go) se registrar. O stub
// devolve errNoWebcam: enquanto a captura real não está ligada, a feature
// degrada com elegância ("sem câmera") em vez de quebrar.
var newWebcamCapturerFn = func() (webcamCapturer, error) { return nil, errNoWebcam }
