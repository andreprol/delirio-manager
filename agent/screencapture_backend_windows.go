package main

import (
	"errors"
	"fmt"
	"time"
)

// screencapture_backend_windows.go concentra a decisão de QUAL mecanismo de
// captura de tela usar — DXGI Desktop Duplication (screencapture_dxgi_windows.go)
// como preferido, GDI clássico (screencapture_windows.go) como fallback.
//
// Achado 29/10/2026: GDI (BitBlt+GetDIBits) falha silenciosamente num driver
// NVIDIA antigo (Daniela-Esc, GPU dupla) mesmo depois de 3 fixes incrementais
// (v1.6.3/1.6.5/1.6.6), cada um revisado e cada revisão achando um bug real
// adicional. Decisão do André: migrar pra DXGI (mesma API que o AnyDesk usa,
// já instalado nas mesmas máquinas e funcionando "de cara"), com GDI mantido
// como fallback automático — nenhuma máquina que já funciona hoje pode
// regredir, mesmo que DXGI falhe ou seja incompatível nalgum hardware.
type screenCapturer interface {
	CaptureJPEG(quality int) ([]byte, error)
	// Bounds devolve o tamanho real da tela que este capturer está
	// transmitindo — usado só pela checagem de newScreenCapturer (abaixo),
	// nunca por injectMouseMove (que continua em screenDimensions() direto,
	// ver comentário em newScreenCapturer).
	Bounds() (width, height int)
	Close()
}

// gdiScreenCapturer embrulha o GDI existente (captureScreenJPEG,
// screencapture_windows.go) na interface screenCapturer — sem nenhuma
// mudança de comportamento, só adaptação. GDI é stateless (cria e destrói
// todo o contexto a cada chamada), então Close() não tem nada a liberar.
type gdiScreenCapturer struct{}

func (gdiScreenCapturer) CaptureJPEG(quality int) ([]byte, error) {
	return captureScreenJPEGFn(quality)
}

func (gdiScreenCapturer) Bounds() (width, height int) {
	w, h, err := screenDimensions()
	if err != nil {
		return 0, 0
	}
	return int(w), int(h)
}

func (gdiScreenCapturer) Close() {}

// newDXGIScreenCapturerFn é var (não função fixa) pra ser mockável em teste
// e pra permitir trocar a implementação em 2 passos (ver ordem de execução
// do plano desta migração): começa apontando pro stub abaixo (sempre
// falha — todo mundo cai pro GDI, zero mudança de comportamento real),
// screencapture_dxgi_windows.go troca pra implementação de verdade.
//
// Assinatura devolve screenCapturer (interface), não *dxgiScreenCapturer
// (ponteiro concreto) — propositalmente, pra nunca correr o risco clássico
// de Go de devolver uma interface não-nil contendo um ponteiro nil quando
// newDXGIScreenCapturer() falha (erra != nil mas o *dxgiScreenCapturer typed
// nil ainda tornaria a interface != nil pro chamador).
var newDXGIScreenCapturerFn = newDXGIScreenCapturerStub

func newDXGIScreenCapturerStub() (screenCapturer, error) {
	return nil, errors.New("captura DXGI ainda não implementada neste build")
}

// newIddScreenCapturerFn: mesmo papel de newDXGIScreenCapturerFn, pro
// backend IDD (screencapture_idd_windows.go) — IDD é tentado ANTES de DXGI
// na cadeia (ver newScreenCapturer), por ser o único dos 3 backends que não
// depende do desktop/sessão ativa (ver screencapture_idd_windows.go pro
// porquê). Stub aqui garante que, se por algum motivo o arquivo _windows.go
// não for linkado, a cadeia cai pra DXGI sem quebrar — mesma defesa já
// usada pro DXGI vs. GDI.
var newIddScreenCapturerFn = newIddScreenCapturerStub

// iddTopologySettleDelay: espera após fechar o IDD antes de criar o DXGI
// (var só pra teste poder zerar).
var iddTopologySettleDelay = 1500 * time.Millisecond

func newIddScreenCapturerStub() (screenCapturer, error) {
	return nil, errors.New("captura IDD ainda não implementada neste build")
}

// newScreenCapturer escolhe o backend de captura: tenta DXGI primeiro, cai
// pro GDI em qualquer falha (criação ou bounds mismatch) — nunca propaga
// erro pro chamador, o pior caso sempre converge pro GDI já validado em
// produção. backend (retorno) é só pra log/observabilidade (ver
// runLiveSessionLoop) — saber, nas 130 máquinas, quantas usam DXGI de
// verdade vs. caem pro fallback.
func newScreenCapturer() (capturer screenCapturer, backend string) {
	return newScreenCapturerWithGDIBounds((gdiScreenCapturer{}).Bounds)
}

// newScreenCapturerWithGDIBounds recebe a função de bounds do GDI como
// parâmetro (em vez de chamar gdiScreenCapturer{}.Bounds()/screenDimensions()
// direto) só pra permitir testar o caminho de bounds-mismatch com um valor
// controlado, sem tocar em gdi_windows.go (screenDimensions() não é
// mockável lá, e não deveria virar var só por causa deste teste — é código
// de produção real, compartilhado com input_windows.go).
func newScreenCapturerWithGDIBounds(gdiBounds func() (int, int)) (capturer screenCapturer, backend string) {
	if iddCap, err := newIddScreenCapturerFn(); err == nil {
		iddW, iddH := iddCap.Bounds()
		gdiW, gdiH := gdiBounds()
		if iddW == gdiW && iddH == gdiH {
			return iddCap, "idd"
		}
		logWarn(fmt.Sprintf(
			"captura: IDD reporta %dx%d mas a tela real (GDI) é %dx%d — caindo pra DXGI/GDI",
			iddW, iddH, gdiW, gdiH))
		iddCap.Close()
		disableIddForProcess(fmt.Sprintf("tamanho %dx%d diferente da tela real %dx%d", iddW, iddH, gdiW, gdiH))
		// Remover o monitor virtual + restaurar topologia reconfigura o
		// vídeo; DXGI criado no meio disso tende a falhar (DuplicateOutput)
		// e cair pro GDI à toa (achado MÉDIO do code-reviewer 10/12).
		time.Sleep(iddTopologySettleDelay)
	} else {
		logWarn(fmt.Sprintf("captura: IDD indisponível (%v) — usando DXGI/GDI", err))
	}

	dxgiCap, err := newDXGIScreenCapturerFn()
	if err != nil {
		logWarn(fmt.Sprintf("captura: DXGI indisponível (%v) — usando GDI", err))
		return gdiScreenCapturer{}, "gdi"
	}

	// Checagem de bounds ANTES de devolver o capturer pro chamador — nunca
	// depois de já ter transmitido frames. injectMouseMove (input_windows.go)
	// continua normalizando cliques contra screenDimensions() (GDI) sem
	// nenhuma mudança; se o DXGI estiver enxergando uma tela de tamanho
	// diferente (ex.: pegou o output errado numa máquina com GPU dupla —
	// risco documentado no plano desta migração), o dashboard escalaria o
	// clique contra a dimensão errada e reintroduziria exatamente a classe
	// de bug (captura e clique discordando do tamanho real) que esta sessão
	// inteira de investigação já tratou no GDI. Cair pro GDI aqui garante
	// que captura e clique sempre concordam, porque GDI nunca pode divergir
	// de si mesmo.
	dxgiW, dxgiH := dxgiCap.Bounds()
	gdiW, gdiH := gdiBounds()
	if dxgiW != gdiW || dxgiH != gdiH {
		logWarn(fmt.Sprintf(
			"captura: DXGI reporta %dx%d mas a tela real (GDI) é %dx%d — usando GDI pra não desalinhar cliques",
			dxgiW, dxgiH, gdiW, gdiH))
		dxgiCap.Close()
		return gdiScreenCapturer{}, "gdi"
	}

	return dxgiCap, "dxgi"
}

// newScreenCapturerFn é var (mesmo padrão de captureScreenJPEGFn/
// startLiveSessionFn) pra ser mockável em teste.
var newScreenCapturerFn = newScreenCapturer

// captureOneScreenshotRetries: um capturer DXGI recém-criado pode não ter
// nenhum frame pronto dentro do timeout curto (dxgiCaptureTimeoutMs, tunado
// pro ticker da sessão viva), e CaptureJPEG recusa de propósito devolver o
// buffer preto do construtor enquanto isso (ver gotFirstFrame em
// screencapture_dxgi_windows.go). Sem repetir, um comando que SEMPRE
// funcionou com GDI falharia de vez em quando com DXGI num desktop estático.
const (
	captureOneScreenshotRetries    = 5
	captureOneScreenshotRetryDelay = 20 * time.Millisecond
	captureOneScreenshotCloseWait  = time.Second
)

// captureOneScreenshotMaxWait: menor que pipeHandlerDeadline, pra ainda dar
// tempo de responder com o GDI quando o driver prende a captura (var só pros
// testes encurtarem).
var captureOneScreenshotMaxWait = 6 * time.Second

// captureOneScreenshotJPEG tira 1 screenshot avulso (comando
// "capture-screenshot") entrando na captura compartilhada do processo
// (livecapture_windows.go): com sessão ao vivo aberta usa o quadro dela, sem
// sessão a captura nasce e morre aqui. Uma captura própria tomaria o único
// DXGI do processo e deixaria a sessão ao vivo no GDI, preto na tela de
// bloqueio -- e o monitoramento pede um print a cada 4s.
//
// Se a captura compartilhada falhar captureOneScreenshotRetries vezes, usa o
// GDI direto: o comando nunca regride vs. o comportamento 100% GDI de antes.
func captureOneScreenshotJPEG(quality int) ([]byte, error) {
	capture := joinSharedCapture(false)
	data, err := waitSharedFrame(capture)
	closed := make(chan struct{})
	safeGo("screenshotClose", func() { defer close(closed); capture.Close() })
	select {
	case <-closed:
	case <-time.After(captureOneScreenshotCloseWait):
		// Presa no driver: esperar mais estouraria o prazo da resposta.
	}
	if err == nil {
		return data, nil
	}
	logWarn(fmt.Sprintf("captura avulsa: falhou (%v) — tentando GDI direto", err))
	return gdiScreenCapturer{}.CaptureJPEG(quality)
}

// waitSharedFrame espera um quadro bom por captureOneScreenshotRetries
// tentativas da captura ou por captureOneScreenshotMaxWait.
func waitSharedFrame(capture *sharedCaptureClient) ([]byte, error) {
	lastErr := errCaptureStarting
	var seen time.Time
	deadline := time.Now().Add(captureOneScreenshotMaxWait)
	for failures := 0; failures < captureOneScreenshotRetries && time.Now().Before(deadline); {
		r := capture.latest()
		if r.ready && r.err == nil {
			return r.data, nil
		}
		if r.ready && !r.at.Equal(seen) {
			seen, lastErr = r.at, r.err
			failures++
		}
		time.Sleep(captureOneScreenshotRetryDelay)
	}
	return nil, lastErr
}
