package main

import (
	"fmt"
	"runtime"
	"time"
)

// screencapture_sessionzero_windows.go: sessionZeroScreenCapturer (GDI) e
// sessionZeroDXGIScreenCapturer (DXGI) implementam screenCapturer
// (screencapture_backend_windows.go) pro modo session-zero (serviço
// capturando direto, sem companion, ver sessiondesktop_windows.go).
//
// Histórico: até 17/11/2026 usava SEMPRE GDI de propósito -- DXGI Desktop
// Duplication amarra numa SESSÃO/adapter de GPU específica, comportamento
// contra tela de login/UAC (secure desktop) não documentado nem testado.
// Confirmado ao vivo nesse dia (AUXILIAR-ASS, Delirio Manager): GDI
// capturava sem erro (depois de 2 fixes reais de BI_BITFIELDS, ver
// screencapture_windows.go) mas devolvia PIXELS PRETOS de verdade na
// desktop "Winlogon" — hipótese mais provável: a tela de login moderna
// (Windows 11) é composta via DWM/hardware, fora do caminho clássico que
// BitBlt consegue ler. André pediu tentar DXGI mesmo sabendo do risco
// (pode ser bloqueio deliberado da Microsoft contra captura de tela segura,
// não bug nosso) -- ver selectLiveSessionCapturer.

type sessionZeroScreenCapturer struct {
	// desktopName: desktop ativa quando o capturer foi criado. O GDI reanexa
	// a cada frame e acompanha a troca sozinho, mas devolve preto na
	// Winlogon -- NeedsRecreate faz a troca de desktop voltar a tentar DXGI.
	desktopName string
	createdAt   time.Time
}

// gdiRetryDXGIAfter: o GDI caiu no lugar do DXGI (falha passageira na
// recriação, ex.: DuplicateOutput negado no meio da troca de desktop) e
// está na Winlogon, onde devolve preto -- de tempos em tempos volta a
// tentar DXGI em vez de deixar a tela de login preta até alguém logar.
const gdiRetryDXGIAfter = 10 * time.Second

// newSessionZeroGDICapturer cria o capturer GDI gravando a desktop atual.
func newSessionZeroGDICapturer() sessionZeroScreenCapturer {
	name, _ := activeDesktopNameFn()
	return sessionZeroScreenCapturer{desktopName: name, createdAt: time.Now()}
}

func (c sessionZeroScreenCapturer) DesktopSwitched() bool { return desktopSwitchedFrom(c.desktopName) }

// NeedsRecreate: a desktop ativa mudou desde a criação, ou passou
// gdiRetryDXGIAfter na Winlogon (ou sem nome conhecido).
func (c sessionZeroScreenCapturer) NeedsRecreate() bool {
	if c.DesktopSwitched() {
		return true
	}
	if c.createdAt.IsZero() || time.Since(c.createdAt) < gdiRetryDXGIAfter {
		return false
	}
	if c.desktopName == "" {
		return true
	}
	now, err := activeDesktopNameFn()
	return err == nil && now == "Winlogon"
}

// desktopSwitchedFrom diz se a desktop ativa agora é outra que não name.
// name "" (não lido na criação) ou erro ao ler agora = false: mantém o
// capturer atual.
func desktopSwitchedFrom(name string) bool {
	if name == "" {
		return false
	}
	now, err := activeDesktopNameFn()
	return err == nil && now != name
}

func (sessionZeroScreenCapturer) CaptureJPEG(quality int) (data []byte, err error) {
	err = withActiveDesktopFn(func() error {
		data, err = captureScreenJPEGFn(quality)
		return err
	})
	return data, err
}

func (sessionZeroScreenCapturer) Bounds() (width, height int) {
	var w, h uintptr
	err := withActiveDesktopFn(func() error {
		var innerErr error
		w, h, innerErr = screenDimensions()
		return innerErr
	})
	if err != nil {
		return 0, 0
	}
	return int(w), int(h)
}

func (sessionZeroScreenCapturer) Close() {}

// sessionZeroDXGIScreenCapturer tenta DXGI Desktop Duplication na desktop
// ativa no momento (Winlogon/Default/Screen-saver) -- diferente de
// sessionZeroScreenCapturer (GDI), que reanexa a thread chamadora a cada
// CaptureJPEG (withActiveDesktopFn), DXGI/D3D11 exigem a MESMA thread do SO
// pro ciclo de vida INTEIRO do device/duplicator (ver comentário de
// runtime.LockOSThread em newDXGIScreenCapturer, screencapture_dxgi_windows.go)
// -- por isso a desktop é anexada e a thread travada 1 VEZ na construção,
// nunca por frame.
//
// Consequência: quando a desktop ativa MUDA no meio da sessão (operador
// digita a senha na tela de login e o Windows troca Winlogon -> Default), a
// duplicação continua presa à desktop antiga e para de receber frames -- o
// dashboard congelava no "Bem-vindo" (visto ao vivo na AUXILIAR-ASS
// 21/12/2026). att.name guarda a desktop da construção; NeedsRecreate
// avisa runLiveSessionFrames (ensureLiveSessionCapturer) pra recriar o
// capturer na desktop nova.
type sessionZeroDXGIScreenCapturer struct {
	att    *threadDesktopAttachment
	dxgi   screenCapturer
	closed bool

	// failures: falhas seguidas de captura. Segunda via de recriação que não
	// depende do nome da desktop (troca ida-e-volta entre 2 frames, ou
	// ACCESS_LOST + DuplicateOutput negado por outro motivo).
	failures int
}

// sessionZeroRecreateAfterFailures: ~2s de falhas seguidas a 10fps.
const sessionZeroRecreateAfterFailures = 20

// activeDesktopNameFn: indireção testável de activeDesktopName.
var activeDesktopNameFn = activeDesktopName

// NeedsRecreate: a desktop ativa mudou desde a criação (ex.: login troca
// Winlogon -> Default; a duplicação presa à desktop antiga dava
// DXGI_ERROR_ACCESS_LOST e DuplicateOutput 0x80070005 pra sempre, dashboard
// congelado no "Bem-vindo" -- AUXILIAR-ASS 21/12/2026), ou a captura falhou
// sessionZeroRecreateAfterFailures vezes seguidas.
func (c *sessionZeroDXGIScreenCapturer) NeedsRecreate() bool {
	return c.failures >= sessionZeroRecreateAfterFailures || c.DesktopSwitched()
}

func (c *sessionZeroDXGIScreenCapturer) DesktopSwitched() bool {
	return desktopSwitchedFrom(c.att.name)
}

// newSessionZeroDXGIScreenCapturerFn: indireção testável, mesmo padrão de
// newDXGIScreenCapturerFn (screencapture_backend_windows.go).
var newSessionZeroDXGIScreenCapturerFn = newSessionZeroDXGIScreenCapturer

// newSessionZeroDXGIScreenCapturer anexa a thread chamadora à desktop ativa
// 1x (OpenInputDesktop+SetThreadDesktop, mesmas chamadas de
// withActiveDesktop) ANTES de criar o device D3D11/duplicator -- a ordem
// importa: sem travar a thread (LockOSThread) antes do SetThreadDesktop, o
// scheduler do Go poderia migrar a goroutine pra outra thread entre o
// SetThreadDesktop e a criação do device DXGI logo em seguida, criando o
// device numa thread que nunca foi anexada à desktop certa.
func newSessionZeroDXGIScreenCapturer() (screenCapturer, error) {
	if err := ensureInteractiveWindowStationFn(); err != nil {
		return nil, err
	}
	runtime.LockOSThread()
	att, err := attachThreadToInputDesktop(true)
	if err != nil {
		runtime.UnlockOSThread()
		return nil, err
	}
	if att.name == "" {
		logWarn("captura session-zero: nome da desktop não lido -- troca de desktop só será detectada por falhas seguidas")
	}
	dxgi, err := newDXGIScreenCapturerFn()
	if err != nil {
		att.detach()
		runtime.UnlockOSThread()
		return nil, err
	}
	return &sessionZeroDXGIScreenCapturer{att: att, dxgi: dxgi}, nil
}

func (c *sessionZeroDXGIScreenCapturer) CaptureJPEG(quality int) ([]byte, error) {
	data, err := c.dxgi.CaptureJPEG(quality)
	if err != nil {
		c.failures++
		return nil, err
	}
	c.failures = 0
	return data, nil
}

func (c *sessionZeroDXGIScreenCapturer) Bounds() (width, height int) {
	return c.dxgi.Bounds()
}

// Close libera o duplicator/device (dxgi.Close, que já chama
// runtime.UnlockOSThread 1x internamente -- ver newDXGIScreenCapturer) e só
// DEPOIS fecha a desktop e destrava a thread que ESTE capturer travou --
// ordem inversa da construção, 2 Lock/2 Unlock no total (1 nosso + 1 do
// DXGI), nunca travado/destravado fora de par.
// Idempotente (closed): um panic entre o Close de ensureLiveSessionCapturer
// e a criação do novo deixaria o defer de runLiveSessionFrames chamando
// Close de novo -- 2º CloseDesktop num handle que o SO pode ter reusado.
func (c *sessionZeroDXGIScreenCapturer) Close() {
	if c.closed {
		return
	}
	c.closed = true
	c.dxgi.Close()
	c.att.detach()
	runtime.UnlockOSThread()
}

// newSessionZeroCapturer tenta DXGI primeiro, cai pro GDI (sessionZeroScreenCapturer,
// já validado em produção) em qualquer falha de criação ou bounds mismatch
// -- mesmo padrão/mesma razão de newScreenCapturerWithGDIBounds
// (screencapture_backend_windows.go), aplicado à desktop ativa do
// session-zero em vez da sessão interativa normal. Nunca propaga erro pro
// chamador.
func newSessionZeroCapturer() (capturer screenCapturer, backend string) {
	return newSessionZeroCapturerWithGDIBounds((sessionZeroScreenCapturer{}).Bounds)
}

// newSessionZeroCapturerWithGDIBounds recebe a função de bounds do GDI como
// parâmetro (em vez de chamar sessionZeroScreenCapturer{}.Bounds() direto)
// só pra permitir testar o caminho de bounds-mismatch com um valor
// controlado, sem depender de desktop/GDI real -- mesmo motivo de
// newScreenCapturerWithGDIBounds (screencapture_backend_windows.go).
func newSessionZeroCapturerWithGDIBounds(gdiBounds func() (int, int)) (capturer screenCapturer, backend string) {
	// Mede o GDI ANTES de tentar criar o DXGI (achado 🟡 do code-reviewer):
	// gdiBounds (sessionZeroScreenCapturer.Bounds) faz seu PRÓPRIO
	// OpenInputDesktop+SetThreadDesktop+LockOSThread (withActiveDesktopFn) --
	// reanexar a desktop na MESMA thread enquanto um device D3D11 do DXGI já
	// está vivo (criado logo abaixo) não tem comportamento documentado nem
	// testado, risco da mesma classe que motivou esta feature toda. Medir
	// antes evita a sobreposição por completo.
	gdiW, gdiH := gdiBounds()

	dxgiCap, err := newSessionZeroDXGIScreenCapturerFn()
	if err != nil {
		logWarn(fmt.Sprintf("captura session-zero: DXGI indisponível (%v) — usando GDI", err))
		return newSessionZeroGDICapturer(), "session-zero-gdi"
	}
	dxgiW, dxgiH := dxgiCap.Bounds()
	if dxgiW != gdiW || dxgiH != gdiH {
		logWarn(fmt.Sprintf(
			"captura session-zero: DXGI reporta %dx%d mas a tela real (GDI) é %dx%d — usando GDI pra não desalinhar cliques",
			dxgiW, dxgiH, gdiW, gdiH))
		dxgiCap.Close()
		return newSessionZeroGDICapturer(), "session-zero-gdi"
	}
	return dxgiCap, "session-zero-dxgi"
}

// newSessionZeroCapturerFn: indireção testável, mesmo padrão de
// newScreenCapturerFn (screencapture_backend_windows.go).
var newSessionZeroCapturerFn = newSessionZeroCapturer
