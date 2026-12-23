package main

import (
	"image/color"
	"runtime"
	"testing"
)

func TestClampJPEGQuality(t *testing.T) {
	if q := clampJPEGQuality(0); q != 1 {
		t.Errorf("clampJPEGQuality(0) = %d, want 1", q)
	}
	if q := clampJPEGQuality(200); q != 100 {
		t.Errorf("clampJPEGQuality(200) = %d, want 100", q)
	}
	if q := clampJPEGQuality(70); q != 70 {
		t.Errorf("clampJPEGQuality(70) = %d, want 70", q)
	}
}

func TestBGRAToRGBA(t *testing.T) {
	// 2 pixels: 1 vermelho puro (BGRA no buffer) + 1 verde puro.
	buf := []byte{
		0, 0, 255, 255, // B=0 G=0 R=255 A=255 -> vermelho
		0, 255, 0, 128, // B=0 G=255 R=0 A=128 -> verde, alpha parcial
	}
	img := bgraToRGBA(buf, 2, 1)

	want := []byte{255, 0, 0, 255, 0, 255, 0, 128}
	if len(img.Pix) != len(want) {
		t.Fatalf("len(img.Pix) = %d, want %d", len(img.Pix), len(want))
	}
	for i, w := range want {
		if img.Pix[i] != w {
			t.Errorf("img.Pix[%d] = %d, want %d", i, img.Pix[i], w)
		}
	}
}

// newPaintedDC: DC em memória com um pixel de cada cor no canto indicado,
// pintado pelo próprio GDI (coordenada e ordem de cor não dependem do código
// testado).
func newPaintedDC(t *testing.T, width, height uintptr, pixels map[[2]int]color.RGBA) uintptr {
	t.Helper()
	runtime.LockOSThread() // a fila de desenho do GDI é por thread
	t.Cleanup(runtime.UnlockOSThread)
	dc, _, err := procCreateCompatibleDC.Call(0)
	if dc == 0 {
		t.Skipf("sem GDI neste ambiente: %v", err)
	}
	bitmap, _, bitsErr := newDIBSection(dc, width, height)
	if bitsErr != nil {
		t.Fatalf("newDIBSection: %v", bitsErr)
	}
	old, _, _ := procSelectObject.Call(dc, bitmap)
	t.Cleanup(func() {
		procSelectObject.Call(dc, old)
		procDeleteObject.Call(bitmap)
		procDeleteDC.Call(dc)
	})
	setPixel := gdi32.NewProc("SetPixelV")
	for at, c := range pixels {
		colorRef := uintptr(c.R) | uintptr(c.G)<<8 | uintptr(c.B)<<16
		if ok, _, err := setPixel.Call(dc, uintptr(at[0]), uintptr(at[1]), colorRef); ok == 0 {
			t.Fatalf("SetPixelV: %v", err)
		}
	}
	return dc
}

func TestCaptureDCKeepsPositionAndColor(t *testing.T) {
	const w, h = 1731, 7 // largura ímpar: cada linha tem que cair no lugar certo
	pixels := map[[2]int]color.RGBA{
		{0, 0}:         {R: 255, G: 10, B: 20},
		{w - 1, 0}:     {R: 1, G: 200, B: 3},
		{0, h - 1}:     {R: 4, G: 5, B: 250},
		{w - 1, h - 1}: {R: 90, G: 80, B: 70},
	}
	img, err := captureDC(newPaintedDC(t, w, h, pixels), w, h)
	if err != nil {
		t.Fatalf("captureDC: %v", err)
	}
	if img.Rect.Dx() != w || img.Rect.Dy() != h {
		t.Fatalf("tamanho = %v, want %dx%d", img.Rect, w, h)
	}
	for at, want := range pixels {
		if got := img.RGBAAt(at[0], at[1]); got.R != want.R || got.G != want.G || got.B != want.B {
			t.Errorf("pixel %v = %v, want %v", at, got, want)
		}
	}
}

func TestCaptureDCReportsFailure(t *testing.T) {
	if _, err := captureDC(0xdead, 10, 10); err == nil {
		t.Error("DC inválido deveria dar erro, não imagem preta")
	}
}

// A 10 quadros por segundo, um objeto GDI vazado por quadro esgota o limite do
// processo (10 mil) em menos de 20 minutos.
func TestCaptureDCDoesNotLeakGDIObjects(t *testing.T) {
	const grGDIObjects = 0
	src := newPaintedDC(t, 64, 48, nil)
	process, _, _ := kernel32.NewProc("GetCurrentProcess").Call()
	getGuiResources := user32.NewProc("GetGuiResources")
	count := func() int { n, _, _ := getGuiResources.Call(process, grGDIObjects); return int(n) }
	for _, tc := range []struct {
		name    string
		width   uintptr
		wantErr bool
	}{
		{"captura que dá certo", 64, false},
		{"largura zero, CreateDIBSection recusa", 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := count()
			for i := 0; i < 200; i++ {
				if _, err := captureDC(src, tc.width, 48); (err != nil) != tc.wantErr {
					t.Fatalf("captureDC: err = %v, wantErr %v", err, tc.wantErr)
				}
			}
			if leaked := count() - before; leaked > 20 {
				t.Errorf("%d objetos GDI a mais depois de 200 capturas", leaked)
			}
		})
	}
}
