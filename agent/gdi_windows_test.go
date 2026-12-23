package main

import (
	"errors"
	"testing"
	"time"
)

// O companion do usuário vive enquanto a sessão dele existir, e ela alterna
// entre RDP e monitor físico com tamanhos diferentes (DANIELA-ESC,
// 23/12/2026): medir 1x por processo recusava o DXGI por "tamanho diferente"
// e desalinhava o clique.
func TestScreenDimensionsRefreshes(t *testing.T) {
	orig := queryScreenDimensionsFn
	reset := func() {
		screenDimMu.Lock()
		screenDimAt, screenDimW, screenDimH = time.Time{}, 0, 0
		screenDimMu.Unlock()
	}
	t.Cleanup(func() { queryScreenDimensionsFn = orig; reset() })
	reset()
	w, h, calls := uintptr(1730), uintptr(896), 0
	var queryErr error
	queryScreenDimensionsFn = func() (uintptr, uintptr, error) { calls++; return w, h, queryErr }
	expire := func() {
		screenDimMu.Lock()
		screenDimAt = screenDimAt.Add(-screenDimTTL)
		screenDimMu.Unlock()
	}
	check := func(what string, wantW, wantH uintptr, wantCalls int) {
		t.Helper()
		gotW, gotH, err := screenDimensions()
		if err != nil || gotW != wantW || gotH != wantH || calls != wantCalls {
			t.Errorf("%s: %dx%d calls=%d err=%v, want %dx%d calls=%d", what, gotW, gotH, calls, err, wantW, wantH, wantCalls)
		}
	}

	check("1a leitura", 1730, 896, 1)
	w, h = 1920, 1080
	check("dentro do prazo usa a guardada", 1730, 896, 1)
	expire()
	check("vencida mede de novo", 1920, 1080, 2)
	expire()
	queryErr = errors.New("GetDC falhou")
	check("falha ao medir mantém a última boa", 1920, 1080, 3)

	reset()
	if _, _, err := screenDimensions(); err == nil {
		t.Error("sem nenhuma medida boa, a falha tem que aparecer")
	}
}
