package main

import (
	"bytes"
	"fmt"
	"image"
	"image/jpeg"
	"sync"
	"syscall"
	"unsafe"
)

// Captura de webcam via Media Foundation (COM), sem cgo e sem bundle de ffmpeg
// — mantém o agent um .exe só. Caminho: MFEnumDeviceSources acha a câmera,
// ActivateObject abre a IMFMediaSource, IMFSourceReader entrega quadros já
// convertidos para RGB32, e o Go encoda em JPEG. Isolado atrás da interface
// webcamCapturer (webcam_windows.go); registrado como newWebcamCapturerFn no
// init abaixo.

// ---- DLLs e procs flat ----
var (
	mfplat      = syscall.NewLazyDLL("mfplat.dll")
	mf          = syscall.NewLazyDLL("mf.dll")
	mfreadwrite = syscall.NewLazyDLL("mfreadwrite.dll")

	procMFStartup                           = mfplat.NewProc("MFStartup")
	procMFCreateAttributes                  = mfplat.NewProc("MFCreateAttributes")
	procMFCreateMediaType                   = mfplat.NewProc("MFCreateMediaType")
	procMFEnumDeviceSources                 = mf.NewProc("MFEnumDeviceSources")
	procMFCreateSourceReaderFromMediaSource = mfreadwrite.NewProc("MFCreateSourceReaderFromMediaSource")

	procCoTaskMemFree2 = ole32.NewProc("CoTaskMemFree") // ole32 já é LazyDLL em folderpicker
)

// ---- Constantes MF ----
const (
	mfVersion        = 0x00020070 // (MF_SDK_VERSION<<16)|MF_API_VERSION
	mfStartupLite    = 1          // MFSTARTUP_NOSOCKET
	readerFirstVideo = 0xFFFFFFFC
	readerAllStreams = 0xFFFFFFFE

	// Índices de vtable (IUnknown ocupa 0,1,2 em todas).
	idxRelease                 = 2
	idxAttrGetUINT64           = 8  // IMFAttributes::GetUINT64
	idxAttrSetUINT32           = 21 // IMFAttributes::SetUINT32
	idxAttrSetGUID             = 24 // IMFAttributes::SetGUID
	idxActivateObject          = 33 // IMFActivate::ActivateObject
	idxMediaTypeSetGUID        = 24 // IMFMediaType : IMFAttributes
	idxReaderSetStreamSel      = 4  // IMFSourceReader::SetStreamSelection
	idxReaderGetCurrentType    = 6
	idxReaderSetCurrentType    = 7
	idxReaderReadSample        = 9
	idxSampleConvertContiguous = 41 // IMFSample::ConvertToContiguousBuffer
	idxBufferLock              = 3  // IMFMediaBuffer::Lock
	idxBufferUnlock            = 4
)

// HRESULTs que significam "câmera indisponível porque outro programa a usa".
const (
	hrAccessDenied        = 0x80070005 // E_ACCESSDENIED
	hrSharingViolation    = 0x80070020 // ERROR_SHARING_VIOLATION
	hrMFDeviceInvalidated = 0xC00D4268 // MF_E_VIDEO_RECORDING_DEVICE_INVALIDATED
	hrMFHWStartStreaming  = 0xC00D3704 // MF_E_HW_MFT_FAILED_START_STREAMING
)

type guid struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

var (
	guidSourceTypeAttr = guid{0xc60ac5fe, 0x252a, 0x478f, [8]byte{0xa0, 0xef, 0xbc, 0x8f, 0xa5, 0xf7, 0xca, 0xd3}} // MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE
	guidVidcap         = guid{0x8ac3587a, 0x4ae7, 0x42d8, [8]byte{0x99, 0xe0, 0x0a, 0x60, 0x13, 0xee, 0xf9, 0x0f}} // ..._VIDCAP_GUID
	iidMediaSource     = guid{0x279a808d, 0xaec7, 0x40c8, [8]byte{0x9c, 0x6b, 0xa6, 0xb4, 0x92, 0xc7, 0x8a, 0x66}} // IID_IMFMediaSource
	guidMajorType      = guid{0x48eba18e, 0xf8c9, 0x4687, [8]byte{0xbf, 0x11, 0x0a, 0x74, 0xc9, 0xf9, 0x6a, 0x8f}} // MF_MT_MAJOR_TYPE
	guidSubtype        = guid{0xf7e34c9a, 0x42e8, 0x4714, [8]byte{0xb7, 0x4b, 0xcb, 0x29, 0xd7, 0x2c, 0x35, 0xe5}} // MF_MT_SUBTYPE
	guidFrameSize      = guid{0x1652c33d, 0xd6b2, 0x4012, [8]byte{0xb8, 0x34, 0x72, 0x03, 0x08, 0x49, 0xa3, 0x7d}} // MF_MT_FRAME_SIZE
	guidMFVideo        = guid{0x73646976, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}} // MFMediaType_Video
	guidRGB32          = guid{0x00000016, 0x0000, 0x0010, [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}} // MFVideoFormat_RGB32
	// MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING: liga o conversor de
	// formato embutido do reader (câmera entrega NV12/YUY2/MJPG; queremos RGB32).
	guidEnableAdvVideoProc = guid{0xfb394f3d, 0xccf1, 0x42ee, [8]byte{0xbb, 0xb3, 0xf9, 0xb8, 0x45, 0xd5, 0x68, 0x1d}}
)

var mfStartupOnce sync.Once

func init() {
	// Produção usa a captura real; os testes de plumbing injetam um fake por
	// cima (withFakeWebcam salva/restaura), então nada abre a câmera em teste.
	newWebcamCapturerFn = newWebcamCapturerMF
}

// comCall chama o método de índice idx na vtable do objeto COM em this.
func comCall(this uintptr, idx int, args ...uintptr) uintptr {
	vtbl := *(*uintptr)(unsafe.Pointer(this))
	method := *(*uintptr)(unsafe.Pointer(vtbl + uintptr(idx)*unsafe.Sizeof(uintptr(0))))
	ret, _, _ := syscall.SyscallN(method, append([]uintptr{this}, args...)...)
	return ret
}

func comRelease(this uintptr) {
	if this != 0 {
		comCall(this, idxRelease)
	}
}

func hrOK(hr uintptr) bool { return int32(hr) >= 0 }

// webcamErrorForHRESULT: "em uso" para os HRESULTs de disputa de dispositivo,
// erro genérico para o resto. Nunca devolve nil (só chamado em falha).
func webcamErrorForHRESULT(hr uintptr) error {
	switch uint32(hr) {
	case hrAccessDenied, hrSharingViolation, hrMFDeviceInvalidated, hrMFHWStartStreaming:
		// Embrulha o HRESULT no sentinela: errors.Is(err, errWebcamInUse)
		// segue verdadeiro (o estado "em uso" continua), mas o log mostra qual
		// HRESULT disparou — essencial pra distinguir disputa real de self-contention.
		return fmt.Errorf("%w (HRESULT 0x%08X)", errWebcamInUse, uint32(hr))
	default:
		return fmt.Errorf("media foundation: HRESULT 0x%08X", uint32(hr))
	}
}

type webcamCapturerMF struct {
	reader uintptr // IMFSourceReader*
	source uintptr // IMFMediaSource*
	width  int
	height int
}

func newWebcamCapturerMF() (webcamCapturer, error) {
	mfStartupOnce.Do(func() {
		procMFStartup.Call(uintptr(mfVersion), uintptr(mfStartupLite)) //nolint:errcheck // idempotente; falha real aparece nas chamadas seguintes
	})

	source, err := openFirstVideoSource()
	if err != nil {
		return nil, err
	}

	var reader uintptr
	hr := procCreateSourceReader(source, &reader)
	if !hrOK(hr) {
		comRelease(source)
		return nil, webcamErrorForHRESULT(hr)
	}

	c := &webcamCapturerMF{reader: reader, source: source}
	if err := c.configureRGB32(); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

// openFirstVideoSource enumera dispositivos de vídeo e ativa o primeiro.
func openFirstVideoSource() (uintptr, error) {
	var attrs uintptr
	if hr, _, _ := procMFCreateAttributes.Call(uintptr(unsafe.Pointer(&attrs)), 1); !hrOK(hr) {
		return 0, webcamErrorForHRESULT(hr)
	}
	defer comRelease(attrs)
	if hr := comCall(attrs, idxAttrSetGUID, uintptr(unsafe.Pointer(&guidSourceTypeAttr)), uintptr(unsafe.Pointer(&guidVidcap))); !hrOK(hr) {
		return 0, webcamErrorForHRESULT(hr)
	}

	var devices uintptr // IMFActivate**
	var count uint32
	hr, _, _ := procMFEnumDeviceSources.Call(attrs, uintptr(unsafe.Pointer(&devices)), uintptr(unsafe.Pointer(&count)))
	if !hrOK(hr) {
		return 0, webcamErrorForHRESULT(hr)
	}
	if count == 0 || devices == 0 {
		if devices != 0 {
			procCoTaskMemFree2.Call(devices) //nolint:errcheck // best-effort
		}
		return 0, errNoWebcam
	}
	// Libera o array (e cada IMFActivate) ao sair; só o primeiro é ativado.
	defer func() {
		ptrs := unsafe.Slice((*uintptr)(unsafe.Pointer(devices)), count)
		for _, a := range ptrs {
			comRelease(a)
		}
		procCoTaskMemFree2.Call(devices) //nolint:errcheck // best-effort
	}()

	first := *(*uintptr)(unsafe.Pointer(devices))
	var source uintptr
	if hr := comCall(first, idxActivateObject, uintptr(unsafe.Pointer(&iidMediaSource)), uintptr(unsafe.Pointer(&source))); !hrOK(hr) {
		return 0, webcamErrorForHRESULT(hr)
	}
	return source, nil
}

func procCreateSourceReader(source uintptr, reader *uintptr) uintptr {
	// Atributos do reader com o processamento avançado de vídeo ligado, senão
	// SetCurrentMediaType(RGB32) devolve MF_E_INVALIDMEDIATYPE em câmeras que
	// só entregam NV12/YUY2/MJPG nativamente.
	var attrs uintptr
	if hr, _, _ := procMFCreateAttributes.Call(uintptr(unsafe.Pointer(&attrs)), 1); !hrOK(hr) {
		return hr
	}
	defer comRelease(attrs)
	comCall(attrs, idxAttrSetUINT32, uintptr(unsafe.Pointer(&guidEnableAdvVideoProc)), 1)
	hr, _, _ := procMFCreateSourceReaderFromMediaSource.Call(source, attrs, uintptr(unsafe.Pointer(reader)))
	return hr
}

// configureRGB32 pede RGB32 na primeira stream de vídeo e lê a resolução
// negociada. O Video Processor do MF converte do formato nativo (NV12/YUY2/
// MJPG) para RGB32 automaticamente.
func (c *webcamCapturerMF) configureRGB32() error {
	// desliga todas, liga só a de vídeo
	comCall(c.reader, idxReaderSetStreamSel, uintptr(readerAllStreams), 0)
	comCall(c.reader, idxReaderSetStreamSel, uintptr(readerFirstVideo), 1)

	var mt uintptr
	if hr, _, _ := procMFCreateMediaType.Call(uintptr(unsafe.Pointer(&mt))); !hrOK(hr) {
		return webcamErrorForHRESULT(hr)
	}
	defer comRelease(mt)
	comCall(mt, idxMediaTypeSetGUID, uintptr(unsafe.Pointer(&guidMajorType)), uintptr(unsafe.Pointer(&guidMFVideo)))
	comCall(mt, idxMediaTypeSetGUID, uintptr(unsafe.Pointer(&guidSubtype)), uintptr(unsafe.Pointer(&guidRGB32)))
	if hr := comCall(c.reader, idxReaderSetCurrentType, uintptr(readerFirstVideo), 0, mt); !hrOK(hr) {
		return webcamErrorForHRESULT(hr)
	}

	var current uintptr
	if hr := comCall(c.reader, idxReaderGetCurrentType, uintptr(readerFirstVideo), uintptr(unsafe.Pointer(&current))); !hrOK(hr) {
		return webcamErrorForHRESULT(hr)
	}
	defer comRelease(current)
	// MF_MT_FRAME_SIZE é um UINT64 empacotado: width nos 32 bits altos, height
	// nos baixos (MFGetAttributeSize não é exportado da DLL, só é macro inline).
	var packed uint64
	if hr := comCall(current, idxAttrGetUINT64, uintptr(unsafe.Pointer(&guidFrameSize)), uintptr(unsafe.Pointer(&packed))); !hrOK(hr) {
		return webcamErrorForHRESULT(hr)
	}
	w, h := uint32(packed>>32), uint32(packed&0xFFFFFFFF)
	if w == 0 || h == 0 {
		return fmt.Errorf("media foundation: resolução inválida %dx%d", w, h)
	}
	c.width, c.height = int(w), int(h)
	return nil
}

// Largura máxima do quadro entregue ao painel. A câmera costuma capturar bem
// maior (até 4K); reduzimos por amostragem na cópia, senão 10fps de 4K afogaria
// a WS. 640 é suficiente para monitorar quem está na máquina.
const webcamMaxWidth = 640

const webcamReadMaxTries = 40 // câmera esquenta nos primeiros quadros; ~alguns segundos de margem

// CaptureJPEG lê um quadro e o encoda em JPEG.
func (c *webcamCapturerMF) CaptureJPEG() ([]byte, error) {
	var sample uintptr
	for try := 0; try < webcamReadMaxTries; try++ {
		var streamIdx, flags uint32
		var ts int64
		sample = 0
		hr := comCall(c.reader, idxReaderReadSample,
			uintptr(readerFirstVideo), 0,
			uintptr(unsafe.Pointer(&streamIdx)), uintptr(unsafe.Pointer(&flags)),
			uintptr(unsafe.Pointer(&ts)), uintptr(unsafe.Pointer(&sample)))
		if !hrOK(hr) {
			return nil, webcamErrorForHRESULT(hr)
		}
		if sample != 0 {
			break
		}
		// sample nil = tick de stream / ainda sem quadro: tenta de novo.
	}
	if sample == 0 {
		return nil, fmt.Errorf("media foundation: sem quadro após %d tentativas", webcamReadMaxTries)
	}
	defer comRelease(sample)

	rgba, err := c.sampleToRGBA(sample)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, rgba, &jpeg.Options{Quality: 70}); err != nil {
		return nil, fmt.Errorf("encode JPEG webcam: %w", err)
	}
	return buf.Bytes(), nil
}

// sampleToRGBA extrai o buffer contíguo RGB32 (BGRA, bottom-up) e devolve um
// *image.RGBA (top-down, ordem RGBA) pronto pro encoder.
func (c *webcamCapturerMF) sampleToRGBA(sample uintptr) (*image.RGBA, error) {
	var buffer uintptr
	if hr := comCall(sample, idxSampleConvertContiguous, uintptr(unsafe.Pointer(&buffer))); !hrOK(hr) {
		return nil, webcamErrorForHRESULT(hr)
	}
	defer comRelease(buffer)

	var data uintptr
	var maxLen, curLen uint32
	if hr := comCall(buffer, idxBufferLock, uintptr(unsafe.Pointer(&data)), uintptr(unsafe.Pointer(&maxLen)), uintptr(unsafe.Pointer(&curLen))); !hrOK(hr) {
		return nil, webcamErrorForHRESULT(hr)
	}
	defer comCall(buffer, idxBufferUnlock)

	need := c.width * c.height * 4
	if int(curLen) < need {
		return nil, fmt.Errorf("media foundation: buffer %d < esperado %d (%dx%d)", curLen, need, c.width, c.height)
	}
	src := unsafe.Slice((*byte)(unsafe.Pointer(data)), need)

	// Downscale por passo inteiro (nearest): step = ceil(width/640). Converte
	// BGRA->RGBA e inverte a vertical (RGB32 do MF é bottom-up) na mesma passada,
	// sem alocar o quadro 4K inteiro.
	step := (c.width + webcamMaxWidth - 1) / webcamMaxWidth
	if step < 1 {
		step = 1
	}
	outW := c.width / step
	outH := c.height / step
	srcRowBytes := c.width * 4

	img := image.NewRGBA(image.Rect(0, 0, outW, outH))
	for oy := 0; oy < outH; oy++ {
		sy := c.height - 1 - oy*step // bottom-up
		srcRow := src[sy*srcRowBytes : sy*srcRowBytes+srcRowBytes]
		dstRow := img.Pix[oy*img.Stride : oy*img.Stride+outW*4]
		for ox := 0; ox < outW; ox++ {
			s := ox * step * 4
			d := ox * 4
			dstRow[d+0] = srcRow[s+2] // R <- B
			dstRow[d+1] = srcRow[s+1] // G
			dstRow[d+2] = srcRow[s+0] // B <- R
			dstRow[d+3] = 0xFF
		}
	}
	return img, nil
}

func (c *webcamCapturerMF) Close() {
	comRelease(c.reader)
	comRelease(c.source)
	c.reader, c.source = 0, 0
}
