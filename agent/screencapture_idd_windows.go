package main

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// screencapture_idd_windows.go — captura de tela via Indirect Display Driver
// (IddCx), desenho de arquitetura aprovado por André em 09/12/2026
// (ver memória do projeto: project_delirio_acesso_remoto_idd). Diferente do
// DXGI Desktop Duplication (screencapture_dxgi_windows.go), que lê direto do
// desktop/sessão ativa, este backend lê do SWAP-CHAIN de um monitor virtual
// mantido pelo driver DelirioIddDriver (C++, UMDF) — alimentado pelo DWM no
// nível do ADAPTADOR, não da sessão. É isso que elimina a classe inteira de
// bugs de tela preta (Winlogon, sessão RDP real, sem ninguém logado — ver
// project_delirio_acesso_remoto_session_zero) que afeta GDI e DXGI.
//
// O driver (fora deste repo Go, agent/driver-idd/) escreve cada frame numa
// seção de memória compartilhada nomeada, protegida por mutex e avisada por
// evento. Este arquivo é o CONSUMIDOR desse canal — nunca cria o driver, só
// assume que ele já está instalado (.inf já presente no sistema) e chama
// SwDeviceCreate pra instanciar o device, exatamente como IddSampleApp.exe/
// RustDeskIddApp.exe fazem, mas direto do próprio delirio-agent.exe (que já
// roda como SYSTEM via o serviço do Delirio Manager), sem precisar de um
// executável C++ adicional.
//
// Layout da memória compartilhada (iddFrameHeader abaixo) tem que bater
// EXATAMENTE com Driver.h/IddFrameHeader (agent/driver-idd/IddSampleDriver/
// Driver.h) — qualquer mudança num lado precisa espelhar no outro.

const (
	iddFrameMappingName = "Global\\DelirioIddFrame"
	iddFrameMutexName   = "Global\\DelirioIddFrameMutex"
	iddFrameEventName   = "Global\\DelirioIddFrameEvent"

	iddFrameMagic   uint32 = 0x44444944 // 'DIDD'
	iddFrameVersion uint32 = 1

	// Mesmo teto de resolução que o driver aloca (Driver.h,
	// IDD_FRAME_MAX_WIDTH/HEIGHT) — define o tamanho da seção a mapear.
	iddFrameMaxWidth  = 3840
	iddFrameMaxHeight = 2160

	// iddFrameWaitTimeoutMs: timeout do WaitForSingleObject no evento de
	// frame novo — mesmo raciocínio do dxgiCaptureTimeoutMs (curto, pra não
	// atrasar o ticker de 100ms de runLiveSessionLoop numa tela estática).
	iddFrameWaitTimeoutMs = 16
	// iddMutexWaitTimeoutMs: timeout pra adquirir o mutex que protege o
	// buffer — deliberadamente maior que o de espera por frame novo, porque
	// aqui já sabemos que HÁ um frame pra copiar; só esperamos o driver
	// terminar de escrever o frame ATUAL.
	iddMutexWaitTimeoutMs = 100
)

// iddFrameHeader espelha Driver.h/IddFrameHeader byte a byte (32 bytes,
// little-endian nativo — mesma CPU em ambos os lados, sem serialização).
type iddFrameHeader struct {
	Magic       uint32
	Version     uint32
	Width       uint32
	Height      uint32
	PitchBytes  uint32
	Reserved    uint32
	FrameSeq    uint64
}

const iddFrameHeaderSize = 32 // sizeof(iddFrameHeader) — checado em init()

func init() {
	if unsafe.Sizeof(iddFrameHeader{}) != iddFrameHeaderSize {
		panic(fmt.Sprintf("iddFrameHeader: tamanho %d difere do esperado %d — layout dessincronizado do driver C++", unsafe.Sizeof(iddFrameHeader{}), iddFrameHeaderSize))
	}
}

var (
	procOpenFileMappingW    = kernel32.NewProc("OpenFileMappingW")
	procMapViewOfFile       = kernel32.NewProc("MapViewOfFile")
	procUnmapViewOfFile     = kernel32.NewProc("UnmapViewOfFile")
	procOpenMutexW          = kernel32.NewProc("OpenMutexW")
	procOpenEventW          = kernel32.NewProc("OpenEventW")
	procWaitForSingleObject = kernel32.NewProc("WaitForSingleObject")
	procReleaseMutex        = kernel32.NewProc("ReleaseMutex")

	swdeviceDLL      = syscall.NewLazyDLL("swdevice.dll")
	procSwDeviceCreate = swdeviceDLL.NewProc("SwDeviceCreate")
	procSwDeviceClose  = swdeviceDLL.NewProc("SwDeviceClose")
)

const (
	fileMapWrite  = 0x2
	fileMapRead   = 0x4
	waitObject0   = 0
	waitTimeout   = 0x102
	waitAbandoned = 0x80
	waitFailed    = 0xFFFFFFFF
)

// swDeviceCreateInfo espelha SW_DEVICE_CREATE_INFO (swdevicedef.h) byte a
// byte em 64-bit: campos ULONG seguidos de ponteiro recebem o mesmo padding
// de 4 bytes que o C insere automaticamente (ver browseInfoW em
// folderpicker_windows.go pro mesmo cuidado já praticado neste projeto).
type swDeviceCreateInfo struct {
	CbSize               uint32
	_                    uint32
	PszInstanceID        *uint16
	PszzHardwareIDs      *uint16
	PszzCompatibleIDs    *uint16
	PContainerID         uintptr
	CapabilityFlags      uint32
	_                    uint32
	PszDeviceDescription *uint16
	PszDeviceLocation    *uint16
	PSecurityDescriptor  uintptr
}

const (
	swDeviceCapabilitiesSilentInstall  = 0x00000002
	swDeviceCapabilitiesNoDisplayInUI  = 0x00000004
	swDeviceCapabilitiesDriverRequired = 0x00000008
)

// utf16MultiSz monta uma PCZZWSTR (lista multi-sz: terminada em dois \0) a
// partir de uma única string — suficiente pro nosso caso (1 hardware ID, 1
// compatible ID), que é exatamente o que o driver declara no seu .inf
// ("IddSampleDriver" no sample — DelirioIddDriver na versão definitiva).
func utf16MultiSz(s string) []uint16 {
	u16, err := syscall.UTF16FromString(s) // já vem com 1 \0 no fim
	if err != nil {
		panic(fmt.Sprintf("utf16MultiSz: string com byte nulo embutido: %q", s))
	}
	return append(u16, 0) // segundo \0 — fecha a multi-sz
}

// iddScreenCapturer implementa screenCapturer lendo frames que o
// DelirioIddDriver escreve na memória compartilhada — nenhuma chamada D3D11/
// DXGI aqui, só IPC com um driver que já faz a parte gráfica.
type iddScreenCapturer struct {
	hSwDevice    uintptr
	hMapping     uintptr
	hMutex       uintptr
	hFrameEvent  uintptr
	pView        uintptr

	width, height int
	gotFirstFrame bool
	lastFrameSeq  uint64

	// bgraBuf/rgbaImg são reusados entre chamadas (evita realocar a cada
	// frame, mesmo padrão de imgBuf em dxgiScreenCapturer) — realocados só
	// quando width/height mudam.
	bgraBuf []byte
	rgbaImg *image.RGBA

	closed bool
	mu     sync.Mutex // CaptureJPEG/Close nunca devem correr concorrentemente — mesma cautela de runtime.LockOSThread no DXGI, aqui por outro motivo (handles do Windows não são seguros pra Close() enquanto uma captura está em andamento)

	// buffers UTF16 mantidos vivos durante o ciclo de vida inteiro do
	// capturer — SwDeviceCreate é assíncrono (confirma via callback), e o
	// GC do Go não sabe que o driver/subsistema ainda referencia esses
	// ponteiros depois que a chamada Call() retorna.
	instanceIDBuf    []uint16
	hardwareIDsBuf   []uint16
	compatibleIDsBuf []uint16
	descriptionBuf   []uint16
}

// iddDeviceCreateDoneCh/iddCreateCallback: SwDeviceCreate confirma de forma
// assíncrona via callback — convertido pra síncrono aqui com um channel,
// mesmo padrão do hEvent+WaitForSingleObject que IddSampleApp.exe usa em
// C++. callbackAddr é calculado 1x (var de pacote, nunca dentro da função de
// criação) pelo mesmo motivo documentado em browseCallbackProcAddr
// (folderpicker_windows.go): syscall.NewCallback aloca de um pool finito que
// nunca é liberado.
var iddCreateCallbackAddr = syscall.NewCallback(iddCreateCallback)

// iddPendingCreate carrega o resultado pro callback — só 1 criação de IDD
// device por vez no processo (SwDeviceCreate não é chamado em paralelo por
// este agent), então uma única var global basta, sem precisar de contexto
// por chamada via pContext.
var iddPendingCreateResult = make(chan error, 1)

func iddCreateCallback(hSwDevice uintptr, createResult uintptr, pContext uintptr, pszDeviceInstanceID uintptr) uintptr {
	hresult := int32(createResult)
	if hresult < 0 {
		iddPendingCreateResult <- fmt.Errorf("SwDeviceCreate callback: HRESULT 0x%08X", uint32(hresult))
	} else {
		iddPendingCreateResult <- nil
	}
	return 0
}

// newIddScreenCapturer cria o software device (se o driver .inf já estiver
// instalado no sistema — ver deploy/install-idd-driver.ps1, ainda não
// escrito) e abre o canal de IPC com ele. Qualquer falha devolve erro —
// newScreenCapturerWithGDIBounds (screencapture_backend_windows.go) decide
// o fallback pra DXGI/GDI, igual já faz hoje entre DXGI e GDI.
func newIddScreenCapturer() (*iddScreenCapturer, error) {
	instanceID, err := syscall.UTF16FromString("DelirioIddDriver")
	if err != nil {
		return nil, fmt.Errorf("instanceID UTF16: %w", err)
	}
	description, err := syscall.UTF16FromString("Delirio Idd Driver")
	if err != nil {
		return nil, fmt.Errorf("description UTF16: %w", err)
	}
	c := &iddScreenCapturer{
		instanceIDBuf:    instanceID,
		hardwareIDsBuf:   utf16MultiSz("DelirioIddDriver"),
		compatibleIDsBuf: utf16MultiSz("DelirioIddDriver"),
		descriptionBuf:   description,
	}

	createInfo := swDeviceCreateInfo{
		CbSize:               uint32(unsafe.Sizeof(swDeviceCreateInfo{})),
		PszInstanceID:        &c.instanceIDBuf[0],
		PszzHardwareIDs:      &c.hardwareIDsBuf[0],
		PszzCompatibleIDs:    &c.compatibleIDsBuf[0],
		CapabilityFlags:      swDeviceCapabilitiesSilentInstall | swDeviceCapabilitiesNoDisplayInUI | swDeviceCapabilitiesDriverRequired,
		PszDeviceDescription: &c.descriptionBuf[0],
	}

	enumeratorName, _ := syscall.UTF16PtrFromString("DelirioIddDriver")
	parentDeviceInstance, _ := syscall.UTF16PtrFromString("HTREE\\ROOT\\0")

	var hSwDevice uintptr
	ret, _, _ := procSwDeviceCreate.Call(
		uintptr(unsafe.Pointer(enumeratorName)),
		uintptr(unsafe.Pointer(parentDeviceInstance)),
		uintptr(unsafe.Pointer(&createInfo)),
		0, 0,
		iddCreateCallbackAddr,
		0,
		uintptr(unsafe.Pointer(&hSwDevice)),
	)
	if int32(ret) < 0 {
		return nil, fmt.Errorf("SwDeviceCreate: HRESULT 0x%08X (driver IDD instalado?)", uint32(ret))
	}

	select {
	case err := <-iddPendingCreateResult:
		if err != nil {
			return nil, err
		}
	case <-time.After(10 * time.Second):
		return nil, errors.New("SwDeviceCreate: timeout esperando confirmação do device")
	}
	c.hSwDevice = hSwDevice

	if err := c.openFrameChannel(); err != nil {
		c.closeSwDevice()
		return nil, err
	}

	return c, nil
}

// openFrameChannel abre (nunca cria — quem cria é o driver, no
// InitFrameIpc de Driver.cpp, no primeiro frame processado) a seção de
// memória compartilhada + mutex + evento. Pode falhar logo após
// SwDeviceCreate retornar: o driver só cria esses objetos quando recebe o
// PRIMEIRO frame real do DWM (AssignSwapChain), o que pode demorar alguns
// segundos — por isso o retry com pequeno backoff abaixo.
func (c *iddScreenCapturer) openFrameChannel() error {
	const retries = 25
	const retryDelay = 200 * time.Millisecond

	var lastErr error
	for i := 0; i < retries; i++ {
		if err := c.tryOpenFrameChannel(); err != nil {
			lastErr = err
			time.Sleep(retryDelay)
			continue
		}
		return nil
	}
	return fmt.Errorf("canal de frame IDD nunca ficou disponível (driver sem swap-chain assignado?): %w", lastErr)
}

func (c *iddScreenCapturer) tryOpenFrameChannel() error {
	namePtr, _ := syscall.UTF16PtrFromString(iddFrameMappingName)
	hMapping, _, errno := procOpenFileMappingW.Call(fileMapRead, 0, uintptr(unsafe.Pointer(namePtr)))
	if hMapping == 0 {
		return fmt.Errorf("OpenFileMappingW: %w", errno)
	}

	sectionSize := uintptr(iddFrameHeaderSize + iddFrameMaxWidth*iddFrameMaxHeight*4)
	pView, _, errno := procMapViewOfFile.Call(hMapping, fileMapRead, 0, 0, sectionSize)
	if pView == 0 {
		procCloseHandle.Call(hMapping) //nolint:errcheck // best-effort cleanup de um handle que acabamos de confirmar inútil
		return fmt.Errorf("MapViewOfFile: %w", errno)
	}

	mutexNamePtr, _ := syscall.UTF16PtrFromString(iddFrameMutexName)
	hMutex, _, errno := procOpenMutexW.Call(0x001F0001 /* SYNCHRONIZE|MUTEX_ALL_ACCESS */, 0, uintptr(unsafe.Pointer(mutexNamePtr)))
	if hMutex == 0 {
		procUnmapViewOfFile.Call(pView)  //nolint:errcheck // best-effort
		procCloseHandle.Call(hMapping)   //nolint:errcheck // best-effort
		return fmt.Errorf("OpenMutexW: %w", errno)
	}

	eventNamePtr, _ := syscall.UTF16PtrFromString(iddFrameEventName)
	hEvent, _, errno := procOpenEventW.Call(0x001F0003 /* SYNCHRONIZE|EVENT_ALL_ACCESS */, 0, uintptr(unsafe.Pointer(eventNamePtr)))
	if hEvent == 0 {
		procCloseHandle.Call(hMutex)     //nolint:errcheck // best-effort
		procUnmapViewOfFile.Call(pView)  //nolint:errcheck // best-effort
		procCloseHandle.Call(hMapping)   //nolint:errcheck // best-effort
		return fmt.Errorf("OpenEventW: %w", errno)
	}

	header := (*iddFrameHeader)(unsafe.Pointer(pView))
	if header.Magic != iddFrameMagic {
		procCloseHandle.Call(hEvent)     //nolint:errcheck // best-effort
		procCloseHandle.Call(hMutex)     //nolint:errcheck // best-effort
		procUnmapViewOfFile.Call(pView)  //nolint:errcheck // best-effort
		procCloseHandle.Call(hMapping)   //nolint:errcheck // best-effort
		return fmt.Errorf("seção de memória com magic inválido (0x%08X) — driver incompatível ou corrompido", header.Magic)
	}

	c.hMapping = hMapping
	c.pView = pView
	c.hMutex = hMutex
	c.hFrameEvent = hEvent
	return nil
}

// CaptureJPEG espera o próximo frame do driver (ou reusa o buffer local se
// o desktop está estático, mesmo raciocínio de gotFirstFrame no DXGI),
// copia pra um buffer Go dentro do mutex, e reaproveita o MESMO
// image/jpeg.Encode já usado pelo backend DXGI — só a origem dos bytes BGRA
// muda, o encode é idêntico.
func (c *iddScreenCapturer) CaptureJPEG(quality int) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	waitResult, _, _ := procWaitForSingleObject.Call(c.hFrameEvent, iddFrameWaitTimeoutMs)
	if waitResult != waitObject0 {
		if !c.gotFirstFrame {
			return nil, errors.New("captura IDD: ainda sem nenhum frame desde o início da sessão")
		}
		// Desktop estático — reusa o último frame copiado, mesmo
		// tratamento do ErrNoImageYet+gotFirstFrame no DXGI.
	} else if err := c.copyFrameLocked(); err != nil {
		return nil, err
	}

	var out bytes.Buffer
	if err := jpeg.Encode(&out, c.rgbaImg, &jpeg.Options{Quality: quality}); err != nil {
		return nil, fmt.Errorf("jpeg.Encode: %w", err)
	}
	return out.Bytes(), nil
}

// copyFrameLocked lê header+payload da memória compartilhada sob o mutex —
// chamado só de dentro de CaptureJPEG (c.mu já segurado). O mutex do
// Windows protege contra o DRIVER escrevendo no meio da nossa leitura; o
// c.mu (Go) protege contra 2 goroutines chamando CaptureJPEG ao mesmo
// tempo no mesmo capturer (não deveria acontecer hoje, mas é barato
// garantir).
func (c *iddScreenCapturer) copyFrameLocked() error {
	waitResult, _, _ := procWaitForSingleObject.Call(c.hMutex, iddMutexWaitTimeoutMs)
	if waitResult != waitObject0 && waitResult != waitAbandoned {
		return errors.New("captura IDD: não conseguiu adquirir o mutex do frame a tempo")
	}
	defer procReleaseMutex.Call(c.hMutex) //nolint:errcheck // best-effort: falha aqui não compromete a leitura já feita

	header := (*iddFrameHeader)(unsafe.Pointer(c.pView))
	width, height, pitch := int(header.Width), int(header.Height), int(header.PitchBytes)
	if width <= 0 || height <= 0 || pitch <= 0 {
		return errors.New("captura IDD: driver ainda não escreveu nenhum frame válido")
	}
	if header.FrameSeq == c.lastFrameSeq && c.gotFirstFrame {
		// Evento disparou mas FrameSeq não mudou — não deveria acontecer
		// (SetEvent só depois do FrameSeq++ no driver), mas não é motivo
		// pra falhar: reusa o buffer atual, que já tem o frame anterior.
		return nil
	}
	c.lastFrameSeq = header.FrameSeq

	if width != c.width || height != c.height {
		c.width, c.height = width, height
		c.bgraBuf = make([]byte, pitch*height)
		c.rgbaImg = image.NewRGBA(image.Rect(0, 0, width, height))
	}

	payload := unsafe.Slice((*byte)(unsafe.Pointer(uintptr(unsafe.Pointer(c.pView))+iddFrameHeaderSize)), pitch*height)
	copy(c.bgraBuf, payload)
	c.convertBgraToRgba(width, height, pitch)

	c.gotFirstFrame = true
	return nil
}

// convertBgraToRgba troca B e R por pixel — mesma conversão que
// outputduplication já faz internamente pro DXGI (aqui é feita
// explicitamente porque lemos o buffer bruto do driver). Extraída de
// copyFrameLocked só pra manter a complexidade ciclomática de cada função
// dentro do limite do projeto (cyclop, max 10).
func (c *iddScreenCapturer) convertBgraToRgba(width, height, pitch int) {
	for y := 0; y < height; y++ {
		srcRow := c.bgraBuf[y*pitch : y*pitch+width*4]
		dstOff := y * c.rgbaImg.Stride
		for x := 0; x < width; x++ {
			b := srcRow[x*4+0]
			g := srcRow[x*4+1]
			r := srcRow[x*4+2]
			a := srcRow[x*4+3]
			d := dstOff + x*4
			c.rgbaImg.Pix[d+0] = r
			c.rgbaImg.Pix[d+1] = g
			c.rgbaImg.Pix[d+2] = b
			c.rgbaImg.Pix[d+3] = a
		}
	}
}

func (c *iddScreenCapturer) Bounds() (width, height int) {
	return c.width, c.height
}

func (c *iddScreenCapturer) closeSwDevice() {
	if c.hSwDevice != 0 {
		procSwDeviceClose.Call(c.hSwDevice) //nolint:errcheck // SwDeviceClose não documenta retorno de erro útil (VOID WINAPI)
		c.hSwDevice = 0
	}
}

// Close libera todos os handles — idempotente, mesmo cuidado de
// dxgiScreenCapturer.Close()/documentado lá (defer duplicado numa edição
// futura não pode causar double-free/crash).
func (c *iddScreenCapturer) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.closed = true

	if c.hFrameEvent != 0 {
		procCloseHandle.Call(c.hFrameEvent) //nolint:errcheck // best-effort
		c.hFrameEvent = 0
	}
	if c.hMutex != 0 {
		procCloseHandle.Call(c.hMutex) //nolint:errcheck // best-effort
		c.hMutex = 0
	}
	if c.pView != 0 {
		procUnmapViewOfFile.Call(c.pView) //nolint:errcheck // best-effort
		c.pView = 0
	}
	if c.hMapping != 0 {
		procCloseHandle.Call(c.hMapping) //nolint:errcheck // best-effort
		c.hMapping = 0
	}
	c.closeSwDevice()
}

// newIddScreenCapturerReal adapta newIddScreenCapturer pra screenCapturer
// (interface) só depois de confirmar err == nil — mesmo cuidado de
// typed-nil-in-interface documentado em newDXGIScreenCapturerReal.
func newIddScreenCapturerReal() (screenCapturer, error) {
	c, err := newIddScreenCapturer()
	if err != nil {
		return nil, err
	}
	return c, nil
}

func init() {
	newIddScreenCapturerFn = newIddScreenCapturerReal
}
