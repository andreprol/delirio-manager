package main

import (
	"bytes"
	"fmt"
	"image"
	"image/jpeg"
	"runtime"
	"syscall"
	"unsafe"
)

func clampJPEGQuality(q int) int {
	if q < 1 {
		return 1
	}
	if q > 100 {
		return 100
	}
	return q
}

const defaultJPEGQuality = 70

// captureScreenJPEGFn permite mock em teste — produção chama captureScreenJPEG de verdade.
var captureScreenJPEGFn = captureScreenJPEG

// user32 e kernel32 já são declarados em activity_windows.go (mesmo
// pacote) — reusados aqui pra procSetLastError. procGetDC/procReleaseDC/
// procGetDeviceCaps ficam em gdi_windows.go (compartilhados com
// input_windows.go via screenDimensions()).
var (
	gdi32                  = syscall.NewLazyDLL("gdi32.dll")
	procCreateCompatibleDC = gdi32.NewProc("CreateCompatibleDC")
	procCreateDIBSection   = gdi32.NewProc("CreateDIBSection")
	procSelectObject       = gdi32.NewProc("SelectObject")
	procBitBlt             = gdi32.NewProc("BitBlt")
	procGdiFlush           = gdi32.NewProc("GdiFlush")
	procDeleteDC           = gdi32.NewProc("DeleteDC")
	procDeleteObject       = gdi32.NewProc("DeleteObject")
	procSetLastError       = kernel32.NewProc("SetLastError")
)

// clearLastError zera o último erro da thread ANTES de uma chamada GDI que
// pode falhar sem chamar SetLastError: sem isto a mensagem traz o erro de
// outra chamada qualquer.
func clearLastError() {
	procSetLastError.Call(0) //nolint:errcheck
}

const (
	srcCopy = 0x00CC0020
	// CAPTUREBLT (0x40000000) foi tentado 17/11/2026 pra resolver pixels
	// pretos na desktop "Winlogon" (commit 3f1d74c) -- REVERTIDO no mesmo
	// dia: achado AO VIVO que a flag quebrava a captura NORMAL (usuário já
	// logado, companion, AUXILIAR-ASS) também, produzindo tela preta numa
	// sessão que sempre funcionou antes. Regressão real num driver
	// específico, não resolveu o problema original (Winlogon continuou
	// preto mesmo com a flag). Nunca reativar sem investigar por que esse
	// driver reage mal a ela -- ver
	// feedback/project_delirio_acesso_remoto_session_zero na memória.
	biRGB        = 0
	dibRGBColors = 0
)

// bitmapInfoHeader é o layout usado por CreateDIBSection.
type bitmapInfoHeader struct {
	Size          uint32
	Width         int32
	Height        int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

// captureScreenJPEG tira 1 print da tela inteira e devolve como JPEG.
//
// Limitação conhecida/aceita pro escopo atual: GetDC(0)/GetDeviceCaps (ver
// screenDimensions em gdi_windows.go) captura só o monitor PRIMÁRIO, não a
// área virtual de múltiplos monitores — aceitável pros PCs físicos de
// loja, majoritariamente single-monitor. Suporte multi-monitor fica pra
// uma task futura caso necessário.
//
// Não testável em CI (precisa de desktop real) — verificar manualmente.
func captureScreenJPEG(quality int) ([]byte, error) {
	// GetLastError é estado por THREAD do SO: sem fixar a goroutine, o Go pode
	// trocá-la de thread entre clearLastError e a chamada GDI.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	quality = clampJPEGQuality(quality)

	width, height, err := screenDimensions()
	if err != nil {
		return nil, fmt.Errorf("screenDimensions: %w", err)
	}

	hdcScreen, _, lastErr := procGetDC.Call(0)
	if hdcScreen == 0 {
		return nil, fmt.Errorf("GetDC falhou: %w", lastErr)
	}
	defer procReleaseDC.Call(0, hdcScreen) //nolint:errcheck

	img, err := captureDC(hdcScreen, width, height)
	if err != nil {
		return nil, err
	}

	var out bytes.Buffer
	if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: quality}); err != nil {
		return nil, fmt.Errorf("jpeg.Encode: %w", err)
	}
	return out.Bytes(), nil
}

// captureDC copia width x height de src pra uma imagem, direto pra uma DIB
// section (memória nossa). Até 23/12/2026 a cópia ia pra um bitmap do driver
// lido com GetDIBits, que na DANIELA-ESC falhava em todo quadro da sessão por
// Área de Trabalho Remota, sem código de erro. Suspeita, não provada: ele era
// chamado com o bitmap ainda selecionado no DC, o que a Microsoft proíbe, mas
// em outras máquinas a mesma chamada funciona.
//
// Quem chama precisa da thread fixa (LockOSThread): GetLastError e a fila que o
// GdiFlush descarrega são por thread.
func captureDC(src, width, height uintptr) (*image.RGBA, error) {
	hdcMem, _, lastErr := procCreateCompatibleDC.Call(src)
	if hdcMem == 0 {
		return nil, fmt.Errorf("CreateCompatibleDC falhou: %w", lastErr)
	}
	defer procDeleteDC.Call(hdcMem) //nolint:errcheck

	hBitmap, pixels, err := newDIBSection(src, width, height)
	if err != nil {
		return nil, err
	}
	// O bitmap só pode ser apagado fora do DC, senão o objeto vaza a cada
	// quadro: os defers rodam de trás pra frente, soltar primeiro.
	defer procDeleteObject.Call(hBitmap) //nolint:errcheck
	clearLastError()
	hOld, _, lastErr := procSelectObject.Call(hdcMem, hBitmap)
	if hOld == 0 {
		// Sem isto o BitBlt desenharia no bitmap 1x1 do DC, com sucesso, e a
		// imagem sairia preta sem erro nenhum.
		return nil, fmt.Errorf("SelectObject falhou: %w", lastErr)
	}
	defer procSelectObject.Call(hdcMem, hOld) //nolint:errcheck

	clearLastError()
	ret, _, lastErr := procBitBlt.Call(hdcMem, 0, 0, width, height, src, 0, 0, srcCopy)
	if ret == 0 {
		return nil, fmt.Errorf("BitBlt falhou (tela %dx%d): %w", width, height, lastErr)
	}
	// O GDI pode enfileirar o desenho; sem isto os pixels podem vir incompletos.
	procGdiFlush.Call() //nolint:errcheck
	return bgraToRGBA(pixels, int(width), int(height)), nil
}

// newDIBSection cria um bitmap de 32 bits, linhas de cima pra baixo. pixels
// aponta pra memória dele e vale até o DeleteObject.
func newDIBSection(dc, width, height uintptr) (hBitmap uintptr, pixels []byte, err error) {
	header := bitmapInfoHeader{
		Size:        uint32(unsafe.Sizeof(bitmapInfoHeader{})),
		Width:       int32(width),
		Height:      -int32(height), // negativo = de cima pra baixo
		Planes:      1,
		BitCount:    32,
		Compression: biRGB,
	}
	var bits unsafe.Pointer
	clearLastError()
	hBitmap, _, lastErr := procCreateDIBSection.Call(
		dc, uintptr(unsafe.Pointer(&header)), dibRGBColors, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if hBitmap == 0 || bits == nil {
		if hBitmap != 0 {
			procDeleteObject.Call(hBitmap) //nolint:errcheck
		}
		return 0, nil, fmt.Errorf("CreateDIBSection falhou (tela %dx%d): %w", width, height, lastErr)
	}
	return hBitmap, unsafe.Slice((*byte)(bits), width*height*4), nil
}

// bgraToRGBA converte pixels BGRA (ordem do Windows em 32 bits) pra image.RGBA.
func bgraToRGBA(buf []byte, width, height int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for i := 0; i < width*height; i++ {
		b, g, r, a := buf[i*4], buf[i*4+1], buf[i*4+2], buf[i*4+3]
		img.Pix[i*4], img.Pix[i*4+1], img.Pix[i*4+2], img.Pix[i*4+3] = r, g, b, a
	}
	return img
}
