package main

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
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
	Magic      uint32
	Version    uint32
	Width      uint32
	Height     uint32
	PitchBytes uint32
	Reserved   uint32
	FrameSeq   uint64
}

const iddFrameHeaderSize = 32

// iddDriverHardwareID TEM que bater com o hw-id do [Models] do .inf instalado
// (agent/driver-idd/IddSampleDriver/IddSampleDriver.inf: "IddSampleDriver").
// Antes era "DelirioIddDriver": o Windows criava o software device SEM driver
// nenhum -> nunca havia adapter IddCx nem monitor (visto ao vivo 10/12/2026
// na AUXILIAR-ASS: QDC_ALL_PATHS nunca subia). Quando o driver for renomeado
// pra versão definitiva, mudar os dois lados juntos.
const iddDriverHardwareID = "IddSampleDriver" // sizeof(iddFrameHeader) — checado em init()

// iddDriverInfName: nome ORIGINAL do .inf do driver (não o oemNN.inf
// publicado). Usado pra saber se o driver está no DriverStore antes de
// tentar SwDeviceCreate -- mudar junto com iddDriverHardwareID ao renomear.
const iddDriverInfName = "iddsampledriver.inf"

// Direitos mínimos que o companion pede nos objetos que o driver cria
// (winnt.h). TEM que bater com o SDDL do usuário interativo (IU) em
// Driver.cpp/InitFrameIpc: pedir mais (ex.: MUTEX_ALL_ACCESS, como antes)
// dá "Acesso negado" mesmo com o DACL certo.
const (
	iddSynchronize      = 0x00100000
	iddMutexModifyState = 0x00000001
	iddMutexAccess      = iddSynchronize | iddMutexModifyState // WaitForSingleObject + ReleaseMutex
	iddEventAccess      = iddSynchronize                       // só WaitForSingleObject
)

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

	// SwDeviceCreate/SwDeviceClose vivem em Cfgmgr32.dll, expostos via o API
	// Set "api-ms-win-devices-swdevice-l1-1-0.dll" -- esse nome nunca existe
	// como arquivo real em System32 (contrato virtual, resolvido pelo loader
	// via apisetschema.dll), diferente de "swdevice.dll" (nome que não existe
	// em lugar nenhum, nem resolvido pelo API Set).
	swdeviceDLL        = syscall.NewLazyDLL("api-ms-win-devices-swdevice-l1-1-0.dll")
	procSwDeviceCreate = swdeviceDLL.NewProc("SwDeviceCreate")
	procSwDeviceClose  = swdeviceDLL.NewProc("SwDeviceClose")

	procSetDisplayConfig            = user32.NewProc("SetDisplayConfig")
	procGetDisplayConfigBufferSizes = user32.NewProc("GetDisplayConfigBufferSizes")
	procQueryDisplayConfig          = user32.NewProc("QueryDisplayConfig")
)

// iddDisabledInProcess: depois da 1a falha do IDD neste processo, as
// próximas sessões/reconexões vão direto pra DXGI/GDI -- senão cada
// reconexão pagaria até ~20s de espera e reaplicaria EXTEND+remoção do
// monitor (tela piscando no terminal da loja). Achado do code-reviewer 10/12.
var iddDisabledInProcess atomic.Bool

// iddActive: 1 capturer IDD por processo. Sessão ao vivo + screenshot avulso
// criando ao mesmo tempo roubariam o callback um do outro e podiam deixar o
// EXTEND permanente (achado ALTO do code-reviewer, rodada 2). O 2o cai pra
// DXGI/GDI. Liberado no Close (depois do restore da topologia).
var iddActive atomic.Bool

func disableIddForProcess(reason string) {
	if !iddDisabledInProcess.Swap(true) {
		logWarn("captura IDD: desativada até o agent reiniciar -- " + reason)
	}
}

// Flags de SetDisplayConfig (wingdi.h) -- equivalente programático do
// Win+P -> "Estender".
const (
	sdcTopologyInternal = 0x00000001
	sdcTopologyClone    = 0x00000002
	sdcTopologyExtend   = 0x00000004
	sdcTopologyExternal = 0x00000008
	sdcApply            = 0x00000080

	qdcAllPaths               = 0x00000001
	qdcDatabaseCurrent        = 0x00000004
	displayConfigPathInfoSize = 72 // sizeof(DISPLAYCONFIG_PATH_INFO)
	displayConfigModeInfoSize = 64 // sizeof(DISPLAYCONFIG_MODE_INFO)
)

// iddCurrentTopology devolve o preset de topologia ativo (INTERNAL/CLONE/
// EXTEND/EXTERNAL -- mesmos valores das flags SDC_TOPOLOGY_*), lido ANTES
// de criar o monitor virtual, pra restaurar depois. Sem isso um EXTEND
// aplicado sobre os monitores físicos (ex.: caixa com 2 telas em Duplicar)
// ficaria gravado no banco de topologia do Windows mesmo após remover o
// IDD e após reboot (achado CRÍTICO do code-reviewer 10/12).
func iddCurrentTopology() (uint32, error) {
	if err := procGetDisplayConfigBufferSizes.Find(); err != nil {
		return 0, fmt.Errorf("resolver GetDisplayConfigBufferSizes: %w", err)
	}
	if err := procQueryDisplayConfig.Find(); err != nil {
		return 0, fmt.Errorf("resolver QueryDisplayConfig: %w", err)
	}
	var nPaths, nModes uint32
	r, _, _ := procGetDisplayConfigBufferSizes.Call(qdcDatabaseCurrent,
		uintptr(unsafe.Pointer(&nPaths)), uintptr(unsafe.Pointer(&nModes)))
	if int32(r) != 0 {
		return 0, fmt.Errorf("GetDisplayConfigBufferSizes: erro Win32 %d", int32(r))
	}
	paths := make([]byte, (nPaths+1)*displayConfigPathInfoSize)
	modes := make([]byte, (nModes+1)*displayConfigModeInfoSize)
	var topo uint32
	r, _, _ = procQueryDisplayConfig.Call(qdcDatabaseCurrent,
		uintptr(unsafe.Pointer(&nPaths)), uintptr(unsafe.Pointer(&paths[0])),
		uintptr(unsafe.Pointer(&nModes)), uintptr(unsafe.Pointer(&modes[0])),
		uintptr(unsafe.Pointer(&topo)))
	if int32(r) != 0 {
		return 0, fmt.Errorf("QueryDisplayConfig: erro Win32 %d", int32(r))
	}
	switch topo {
	case sdcTopologyInternal, sdcTopologyClone, sdcTopologyExtend, sdcTopologyExternal:
		return topo, nil
	}
	return 0, fmt.Errorf("QueryDisplayConfig: topologia desconhecida %d", topo)
}

// iddPathCount: nº de paths possíveis (QDC_ALL_PATHS) -- sobe quando o
// monitor virtual chega e volta quando ele sai. Usado pra só estender
// DEPOIS que o IDD entrou e só restaurar DEPOIS que ele saiu, em vez de
// estimar por tempo (achados MÉDIO do code-reviewer, rodada 2).
func iddPathCount() (uint32, error) {
	var nPaths, nModes uint32
	for attempt := 0; attempt < 3; attempt++ {
		r, _, _ := procGetDisplayConfigBufferSizes.Call(qdcAllPaths,
			uintptr(unsafe.Pointer(&nPaths)), uintptr(unsafe.Pointer(&nModes)))
		if int32(r) == 0 {
			return nPaths, nil
		}
		if int32(r) != 122 { // ERROR_INSUFFICIENT_BUFFER: hotplug no meio, tenta de novo
			return 0, fmt.Errorf("GetDisplayConfigBufferSizes(ALL_PATHS): erro Win32 %d", int32(r))
		}
	}
	return 0, errors.New("GetDisplayConfigBufferSizes(ALL_PATHS): topologia mudando sem parar")
}

// iddApplyTopology aplica um preset SDC_TOPOLOGY_* (restauração).
func iddApplyTopology(topo uint32) error {
	r, _, _ := procSetDisplayConfig.Call(0, 0, 0, 0, uintptr(topo|sdcApply))
	if int32(r) != 0 {
		return fmt.Errorf("SetDisplayConfig(topologia %d): erro Win32 %d", topo, int32(r))
	}
	return nil
}

// iddExtendDesktop pede ao Windows pra estender a área de trabalho pra todos
// os monitores conectados, incluindo o virtual recém-criado pelo
// SwDeviceCreate. Sem isso o monitor IDD existe mas fica FORA da topologia
// ativa e o DWM nunca chama AssignSwapChain -> driver nunca cria o canal de
// frame (visto ao vivo na AUXILIAR-ASS 10/12/2026: OpenFileMappingW "arquivo
// não encontrado", e Configurações de exibição mostrando 1 tela só). O
// DisplaySwitch /extend da Fase C não resolve: roda antes do device existir
// (ele só nasce aqui) e como SYSTEM, fora da sessão do usuário. Tem que rodar
// no companion (sessão interativa), que é quem chama esta função.
func iddExtendDesktop() error {
	if err := procSetDisplayConfig.Find(); err != nil {
		return fmt.Errorf("resolver SetDisplayConfig: %w", err)
	}
	ret, _, _ := procSetDisplayConfig.Call(0, 0, 0, 0, sdcTopologyExtend|sdcApply)
	// LONG: só os 32 bits baixos de RAX valem no x64.
	if r := int32(ret); r != 0 {
		return fmt.Errorf("SetDisplayConfig(EXTEND): erro Win32 %d", r)
	}
	return nil
}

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
	hSwDevice   uintptr
	hMapping    uintptr
	hMutex      uintptr
	hFrameEvent uintptr
	pView       uintptr

	width, height int
	gotFirstFrame bool
	lastFrameSeq  uint64

	// bgraBuf/rgbaImg são reusados entre chamadas (evita realocar a cada
	// frame, mesmo padrão de imgBuf em dxgiScreenCapturer) — realocados só
	// quando width/height mudam.
	bgraBuf []byte
	rgbaImg *image.RGBA

	// savedTopology: preset SDC_TOPOLOGY_* de antes do monitor virtual;
	// extended: nós aplicamos EXTEND (só então Close restaura).
	savedTopology uint32
	basePaths     uint32 // QDC_ALL_PATHS antes do monitor virtual
	extended      bool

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
	if iddDisabledInProcess.Load() {
		return nil, errors.New("IDD desativada neste processo após falha anterior")
	}
	// Sem o driver no DriverStore (a frota inteira, hoje), nem tenta: evita
	// SwDeviceCreate + espera de até ~10s em toda sessão nas máquinas sem
	// driver, onde o resultado é sempre cair pra DXGI/GDI.
	if !iddDriverInstalled() {
		disableIddForProcess("driver IDD não instalado nesta máquina")
		return nil, errors.New("driver IDD não instalado")
	}
	if !iddActive.CompareAndSwap(false, true) {
		return nil, errors.New("IDD já em uso por outra captura neste processo")
	}
	c, err := newIddScreenCapturerOnce()
	if err != nil {
		// caminhos de erro já chamaram c.Close() (que libera) quando havia
		// device; Store(false) aqui cobre os que falham antes disso.
		iddActive.Store(false)
		disableIddForProcess(err.Error())
	}
	return c, err
}

// iddDriverInstalled: o driver publicado (pnputil /add-driver) deixa uma pasta
// <inf>_<arch>_<hash> no DriverStore, legível por usuário comum -- o companion
// roda como o usuário logado, sem elevação. O registro (DriverDatabase) não
// serve: sem admin a subchave do driver não aparece (visto 21/12/2026).
// Não consegue listar = assume instalado (comportamento anterior): o gate só
// corta quando tem certeza de que o driver falta.
func iddDriverInstalled() bool {
	sysDir, err := windows.GetSystemDirectory()
	if err != nil {
		return true
	}
	entries, err := os.ReadDir(filepath.Join(sysDir, "DriverStore", "FileRepository"))
	if err != nil {
		return true
	}
	prefix := iddDriverInfName + "_"
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(strings.ToLower(e.Name()), prefix) {
			return true
		}
	}
	return false
}

// iddResolveSwDeviceProcs: Load/Find explícitos (erro, nunca panic) -- ver
// comentário em newIddScreenCapturerOnce.
func iddResolveSwDeviceProcs() error {
	if err := swdeviceDLL.Load(); err != nil {
		return fmt.Errorf("carregar %s: %w", swdeviceDLL.Name, err)
	}
	if err := procSwDeviceCreate.Find(); err != nil {
		return fmt.Errorf("resolver SwDeviceCreate: %w", err)
	}
	if err := procSwDeviceClose.Find(); err != nil {
		return fmt.Errorf("resolver SwDeviceClose: %w", err)
	}
	return nil
}

// snapshotTopology guarda a topologia e a contagem de paths ANTES do
// monitor virtual existir: é isso que Close restaura/espera. Sem conseguir
// ler, não arrisca mexer na topologia: aborta o IDD.
func (c *iddScreenCapturer) snapshotTopology() error {
	topo, err := iddCurrentTopology()
	if err != nil {
		return fmt.Errorf("ler topologia atual (necessária pra restaurar depois): %w", err)
	}
	basePaths, err := iddPathCount()
	if err != nil {
		return fmt.Errorf("contar paths de vídeo antes do IDD: %w", err)
	}
	c.savedTopology = topo
	c.basePaths = basePaths
	return nil
}

// waitIddCreateCallback espera a confirmação assíncrona do SwDeviceCreate.
func waitIddCreateCallback() error {
	select {
	case err := <-iddPendingCreateResult:
		return err
	case <-time.After(10 * time.Second):
		return errors.New("SwDeviceCreate: timeout esperando confirmação do device")
	}
}

func newIddScreenCapturerOnce() (*iddScreenCapturer, error) {
	// LazyDLL.Load()/LazyProc.Find() devolvem error; LazyProc.Call sozinho
	// faz panic se o DLL/símbolo não resolver -- diferente de user32/kernel32/
	// gdi32 (sempre presentes, panic aceitável), o API Set do swdevice pode
	// faltar em builds/edições específicas. Checar aqui ANTES de qualquer
	// Call real garante que essa função sempre devolve error (nunca panic),
	// preservando o fallback pra DXGI/GDI que newScreenCapturerWithGDIBounds
	// espera (achado em code review, 10/12/2026).
	if err := iddResolveSwDeviceProcs(); err != nil {
		return nil, err
	}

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
		hardwareIDsBuf:   utf16MultiSz(iddDriverHardwareID),
		compatibleIDsBuf: utf16MultiSz(iddDriverHardwareID),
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

	if err := c.snapshotTopology(); err != nil {
		return nil, err
	}

	// Resultado atrasado de uma criação anterior que deu timeout não pode
	// ser lido como se fosse desta (canal com buffer 1).
	select {
	case <-iddPendingCreateResult:
	default:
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

	c.hSwDevice = hSwDevice
	if err := waitIddCreateCallback(); err != nil {
		c.Close() // não vaza o handle do device
		return nil, err
	}

	if err := c.openFrameChannel(); err != nil {
		c.Close() // remove o monitor E restaura a topologia original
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
	// 10s no total: o monitor virtual precisa chegar (IddCxMonitorArrival),
	// entrar na topologia via iddExtendDesktop e o DWM assignar o swap-chain.
	const retries = 50
	const retryDelay = 200 * time.Millisecond
	// Reaplica o EXTEND a cada ~2s: logo após SwDeviceCreate o monitor pode
	// ainda não ter chegado, e EXTEND aplicado antes disso não o inclui.
	// SetDisplayConfig(EXTEND) é idempotente com a topologia já estendida.
	const extendEvery = 10
	// 1o EXTEND só após ~1s: aplicado antes do monitor virtual chegar ele
	// mexeria só nos monitores físicos (achado CRÍTICO do code-reviewer).
	const extendFirstAt = 5

	var lastErr error
	for i := 0; i < retries; i++ {
		if i >= extendFirstAt && (i-extendFirstAt)%extendEvery == 0 {
			// Só estende com o monitor virtual já presente -- senão o EXTEND
			// valeria pro conjunto só de monitores físicos e ficaria gravado.
			if n, perr := iddPathCount(); perr != nil || n <= c.basePaths {
				logInfo(fmt.Sprintf("captura IDD: monitor virtual ainda não apareceu (paths %d, antes %d, err %v)", n, c.basePaths, perr))
			} else if err := iddExtendDesktop(); err != nil {
				logWarn(fmt.Sprintf("captura IDD: tentativa %d de estender a área de trabalho falhou: %v", (i-extendFirstAt)/extendEvery+1, err))
			} else {
				c.extended = true
				logInfo(fmt.Sprintf("captura IDD: área de trabalho estendida (tentativa %d, topologia original %d)", (i-extendFirstAt)/extendEvery+1, c.savedTopology))
			}
		}
		if err := c.tryOpenFrameChannel(); err != nil {
			lastErr = err
			time.Sleep(retryDelay)
			continue
		}
		return nil
	}
	return fmt.Errorf("canal de frame IDD nunca ficou disponível (driver sem swap-chain assignado?): %w", lastErr)
}

// readIddHeaderDims lê Width/Height sob o mutex do driver (consistentes
// entre si); 0x0 se o mutex não vier a tempo.
func readIddHeaderDims(hMutex uintptr, header *iddFrameHeader) (w, h uint32) {
	wr, _, _ := procWaitForSingleObject.Call(hMutex, iddMutexWaitTimeoutMs)
	if wr != waitObject0 && wr != waitAbandoned {
		return 0, 0
	}
	w, h = header.Width, header.Height
	procReleaseMutex.Call(hMutex) //nolint:errcheck // best-effort
	return w, h
}

func iddDimsValid(w, h int) bool {
	return w > 0 && h > 0 && w <= iddFrameMaxWidth && h <= iddFrameMaxHeight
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
	hMutex, _, errno := procOpenMutexW.Call(iddMutexAccess, 0, uintptr(unsafe.Pointer(mutexNamePtr)))
	if hMutex == 0 {
		procUnmapViewOfFile.Call(pView) //nolint:errcheck // best-effort
		procCloseHandle.Call(hMapping)  //nolint:errcheck // best-effort
		return fmt.Errorf("OpenMutexW: %w", errno)
	}

	eventNamePtr, _ := syscall.UTF16PtrFromString(iddFrameEventName)
	hEvent, _, errno := procOpenEventW.Call(iddEventAccess, 0, uintptr(unsafe.Pointer(eventNamePtr)))
	if hEvent == 0 {
		procCloseHandle.Call(hMutex)    //nolint:errcheck // best-effort
		procUnmapViewOfFile.Call(pView) //nolint:errcheck // best-effort
		procCloseHandle.Call(hMapping)  //nolint:errcheck // best-effort
		return fmt.Errorf("OpenEventW: %w", errno)
	}

	header := (*iddFrameHeader)(unsafe.Pointer(pView))
	if header.Magic != iddFrameMagic {
		procCloseHandle.Call(hEvent)    //nolint:errcheck // best-effort
		procCloseHandle.Call(hMutex)    //nolint:errcheck // best-effort
		procUnmapViewOfFile.Call(pView) //nolint:errcheck // best-effort
		procCloseHandle.Call(hMapping)  //nolint:errcheck // best-effort
		return fmt.Errorf("seção de memória com magic inválido (0x%08X) — driver incompatível ou corrompido", header.Magic)
	}

	// Bounds() logo após a criação: newScreenCapturerWithGDIBounds compara
	// com o GDI ANTES do primeiro CaptureJPEG -- sem isto c.width/height
	// ficavam 0x0 e o IDD era recusado sempre, mesmo com frames chegando.
	// Lido sob o mutex do driver (Width/Height consistentes entre si); 0 =
	// seção criada mas sem frame escrito ainda -> erro, o retry continua.
	w, h := readIddHeaderDims(hMutex, header)
	if !iddDimsValid(int(w), int(h)) {
		procCloseHandle.Call(hEvent)    //nolint:errcheck // best-effort
		procCloseHandle.Call(hMutex)    //nolint:errcheck // best-effort
		procUnmapViewOfFile.Call(pView) //nolint:errcheck // best-effort
		procCloseHandle.Call(hMapping)  //nolint:errcheck // best-effort
		return fmt.Errorf("canal IDD aberto mas sem frame válido ainda (%dx%d)", w, h)
	}

	c.hMapping = hMapping
	c.pView = pView
	c.hMutex = hMutex
	c.hFrameEvent = hEvent
	c.width, c.height = int(w), int(h)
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
// validateIddFrame: header corrompido/de outra versão do driver não pode
// fazer o unsafe.Slice de copyFrameLocked ler fora da view nem o convert dar
// panic de índice.
func validateIddFrame(width, height, pitch int) error {
	if width <= 0 || height <= 0 || pitch <= 0 {
		return errors.New("captura IDD: driver ainda não escreveu nenhum frame válido")
	}
	if !iddDimsValid(width, height) || pitch < width*4 || pitch*height > iddFrameMaxWidth*iddFrameMaxHeight*4 {
		return fmt.Errorf("captura IDD: header de frame inválido (%dx%d pitch %d)", width, height, pitch)
	}
	return nil
}

// ensureFrameBuffers (re)aloca os buffers quando dimensão/pitch mudam.
func (c *iddScreenCapturer) ensureFrameBuffers(width, height, pitch int) {
	// rgbaImg == nil: dimensões já vieram do header em tryOpenFrameChannel,
	// mas os buffers só são alocados aqui, no primeiro frame.
	if width != c.width || height != c.height || c.rgbaImg == nil || len(c.bgraBuf) != pitch*height {
		c.width, c.height = width, height
		c.bgraBuf = make([]byte, pitch*height)
		c.rgbaImg = image.NewRGBA(image.Rect(0, 0, width, height))
	}
}

func (c *iddScreenCapturer) copyFrameLocked() error {
	waitResult, _, _ := procWaitForSingleObject.Call(c.hMutex, iddMutexWaitTimeoutMs)
	if waitResult != waitObject0 && waitResult != waitAbandoned {
		return errors.New("captura IDD: não conseguiu adquirir o mutex do frame a tempo")
	}
	defer procReleaseMutex.Call(c.hMutex) //nolint:errcheck // best-effort: falha aqui não compromete a leitura já feita

	header := (*iddFrameHeader)(unsafe.Pointer(c.pView))
	width, height, pitch := int(header.Width), int(header.Height), int(header.PitchBytes)
	if err := validateIddFrame(width, height, pitch); err != nil {
		return err
	}
	if header.FrameSeq == c.lastFrameSeq && c.gotFirstFrame {
		// Evento disparou mas FrameSeq não mudou — não deveria acontecer
		// (SetEvent só depois do FrameSeq++ no driver), mas não é motivo
		// pra falhar: reusa o buffer atual, que já tem o frame anterior.
		return nil
	}
	c.lastFrameSeq = header.FrameSeq

	c.ensureFrameBuffers(width, height, pitch)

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
	c.mu.Lock()
	defer c.mu.Unlock()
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
	c.restoreTopologyLocked()
	iddActive.Store(false)
}

// restoreTopologyLocked devolve a topologia de antes do monitor virtual
// (só se nós aplicamos EXTEND). Chamado depois de remover o device, pra o
// preset valer pro conjunto de monitores FÍSICOS.
func (c *iddScreenCapturer) restoreTopologyLocked() {
	if !c.extended || c.savedTopology == 0 {
		return
	}
	c.extended = false
	// SwDeviceClose é assíncrono pro subsistema de vídeo: espera o monitor
	// virtual sair (contagem de paths volta à de antes) antes de reaplicar o
	// preset, senão ele valeria pro conjunto {físicos + IDD}. Até ~3s.
	for i := 0; i < 30; i++ {
		if n, err := iddPathCount(); err == nil && n <= c.basePaths {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := iddApplyTopology(c.savedTopology); err != nil {
		logWarn(fmt.Sprintf("captura IDD: falha restaurando topologia original %d: %v", c.savedTopology, err))
		return
	}
	logInfo(fmt.Sprintf("captura IDD: topologia original %d restaurada", c.savedTopology))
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
