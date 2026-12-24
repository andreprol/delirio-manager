package main

import (
	"bytes"
	"errors"
	"image/jpeg"
	"os"
	"testing"
)

// Verificação real: abre a câmera DESTA máquina via Media Foundation, captura
// 1 quadro e confere que é um JPEG decodificável de tamanho plausível. Pula se
// não houver câmera (CI, máquina de loja sem webcam) — ali a cobertura fica no
// mapeamento de erro (TestMFErrorToWebcamError) e nos testes do controlador.
func TestMFCaptureRealCamera(t *testing.T) {
	cap, err := newWebcamCapturerMF()
	if errors.Is(err, errNoWebcam) {
		t.Skip("sem webcam nesta máquina — captura real não verificável aqui")
	}
	if errors.Is(err, errWebcamInUse) {
		t.Skip("webcam em uso por outro programa — feche-o para rodar este teste")
	}
	if err != nil {
		t.Fatalf("newWebcamCapturerMF: %v", err)
	}
	defer cap.Close()

	jpg, err := cap.CaptureJPEG()
	if err != nil {
		t.Fatalf("CaptureJPEG: %v", err)
	}
	if !bytes.HasPrefix(jpg, []byte{0xFF, 0xD8}) {
		t.Fatalf("saída não começa com SOI de JPEG: % x", jpg[:4])
	}
	img, err := jpeg.Decode(bytes.NewReader(jpg))
	if err != nil {
		t.Fatalf("JPEG não decodifica: %v", err)
	}
	b := img.Bounds()
	if b.Dx() < 16 || b.Dy() < 16 {
		t.Errorf("quadro pequeno demais: %dx%d", b.Dx(), b.Dy())
	}
	if dump := os.Getenv("WEBCAM_DUMP"); dump != "" {
		if werr := os.WriteFile(dump, jpg, 0o644); werr != nil {
			t.Fatalf("dump: %v", werr)
		}
		t.Logf("dump em %s", dump)
	}
	t.Logf("captura real OK: %dx%d, %d bytes JPEG", b.Dx(), b.Dy(), len(jpg))
}

func TestMFErrorToWebcamError(t *testing.T) {
	cases := []struct {
		name string
		hr   uintptr
		want error
	}{
		{"acesso negado", hrAccessDenied, errWebcamInUse},
		{"sharing violation", hrSharingViolation, errWebcamInUse},
		{"device invalidated", hrMFDeviceInvalidated, errWebcamInUse},
		{"hw mft start streaming", hrMFHWStartStreaming, errWebcamInUse},
		{"outro HRESULT", 0x80004005, nil}, // E_FAIL genérico: não vira "em uso"
	}
	for _, c := range cases {
		got := webcamErrorForHRESULT(c.hr)
		if c.want == nil {
			if got == nil {
				t.Errorf("%s: esperava erro genérico não-nil", c.name)
			} else if errors.Is(got, errWebcamInUse) || errors.Is(got, errNoWebcam) {
				t.Errorf("%s: não devia mapear para em-uso/sem-câmera, veio %v", c.name, got)
			}
			continue
		}
		if !errors.Is(got, c.want) {
			t.Errorf("%s: got %v, quer %v", c.name, got, c.want)
		}
	}
}
