import { render, screen, fireEvent, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { LiveSessionWindow } from '../components/LiveSessionWindow'

const sendInputMock = vi.fn()
const sendMouseEventMock = vi.fn()
const sendKeyEventMock = vi.fn()
const sendClipboardPasteMock = vi.fn()
const sendFileTransferMock = vi.fn()
const sendFileDownloadMock = vi.fn()
const sendListRemoteDirMock = vi.fn()
const sendBrowseRemoteFolderMock = vi.fn()
const abandonBrowseRemoteFolderMock = vi.fn()
const sendClipboardGetFileMock = vi.fn()
const sendClipboardGetSequenceMock = vi.fn()
const sendWebcamControlMock = vi.fn()
const sendWebcamKillHolderMock = vi.fn()
const reconnectMock = vi.fn()
let lastUseLiveSessionArgs = null

vi.mock('../hooks/useLiveSession', () => ({
  useLiveSession: (args) => {
    lastUseLiveSessionArgs = args
    return {
      sendInput: sendInputMock,
      sendMouseEvent: sendMouseEventMock,
      sendKeyEvent: sendKeyEventMock,
      sendClipboardPaste: sendClipboardPasteMock,
      sendFileTransfer: sendFileTransferMock,
      sendFileDownload: sendFileDownloadMock,
      sendListRemoteDir: sendListRemoteDirMock,
      sendBrowseRemoteFolder: sendBrowseRemoteFolderMock,
      abandonBrowseRemoteFolder: abandonBrowseRemoteFolderMock,
      sendClipboardGetFile: sendClipboardGetFileMock,
      sendClipboardGetSequence: sendClipboardGetSequenceMock,
      sendWebcamControl: sendWebcamControlMock,
      sendWebcamKillHolder: sendWebcamKillHolderMock,
      reconnect: reconnectMock,
    }
  },
}))

vi.mock('../api', () => ({
  api: {
    // getMachine/live.start: reconexão persistente através de reboot (ver
    // status 'waiting-for-machine', LiveSessionWindow.jsx) -- default
    // 'offline' pra nenhum teste existente (que nunca entra nesse status)
    // disparar o polling sem querer; os testes dedicados sobrescrevem com
    // mockResolvedValueOnce/mockImplementation.
    getMachine: vi.fn().mockResolvedValue({ status: 'offline' }),
    live: {
      start: vi.fn().mockResolvedValue({ sessionId: 's-new', dashboardToken: 'tok-new', mode: 'normal' }),
      stop: vi.fn().mockResolvedValue({ ok: true }),
      getFileUploadUrl: vi.fn().mockResolvedValue({ uploadUrl: 'https://blob/x?sas-up', downloadUrl: 'https://blob/x?sas-down' }),
      getFileDownloadUrl: vi.fn().mockResolvedValue({ uploadUrl: 'https://blob/y?sas-up', downloadUrl: 'https://blob/y?sas-down' }),
    },
  },
  setServerUrl: vi.fn(),
  setAdminSecret: vi.fn(),
}))

import { api, setServerUrl, setAdminSecret } from '../api'

function fireLiveSessionInit(data) {
  const cb = window.electronAPI.onLiveSessionInit.mock.calls[0][0]
  act(() => { cb(data) })
}

// A janela só encerra pelo X (não existe mais botão "Encerrar sessão") —
// main.js manda 'live-session-cleanup-and-close' via IPC quando o operador
// fecha a janela; os testes simulam isso chamando o callback registrado.
function fireCleanupAndClose() {
  const cb = window.electronAPI.onCleanupAndClose.mock.calls[0][0]
  return cb()
}

beforeEach(() => {
  vi.clearAllMocks()
  lastUseLiveSessionArgs = null
  window.electronAPI = {
    onLiveSessionInit: vi.fn(() => () => {}),
    onCleanupAndClose: vi.fn(() => () => {}),
    cleanupDone: vi.fn(),
    reportCleanupProgress: vi.fn(),
    reportCleanupFailed: vi.fn(),
    convertRecording: vi.fn().mockResolvedValue({ saved: true }),
    getConfig: vi.fn().mockResolvedValue({ serverUrl: 'https://s.example.com', adminSecret: 'secret-xyz' }),
    readClipboardText: vi.fn().mockResolvedValue('shutdown /s /t 300'),
    readClipboardFilePath: vi.fn().mockResolvedValue(null),
    readLocalFile: vi.fn().mockResolvedValue(new ArrayBuffer(0)),
    getPathForFile: vi.fn().mockResolvedValue('C:\\Users\\Andre\\Downloads\\driver.exe'),
    downloadFile: vi.fn().mockResolvedValue(true),
    listLocalDir: vi.fn().mockResolvedValue({ path: 'C:\\Users\\Andre\\Desktop', entries: [] }),
    onNormalWindowVisibilityChange: vi.fn((cb) => {
      window.electronAPI.__fireNormalWindowVisibility = (data) => cb(data)
      return () => {}
    }),
    getNormalWindowVisibility: vi.fn().mockResolvedValue({ visibleNormalCount: 0 }),
    onWinKeyCombo: vi.fn((cb) => {
      window.electronAPI.__fireWinKeyCombo = (combo) => cb(combo)
      return () => {}
    }),
    // onDownloadDone/writeFileToClipboard: fluxo Ctrl+C remoto->local (ver
    // handleCtrlCFromRemote/useEffect de onDownloadDone em
    // LiveSessionWindow.jsx) -- __fireDownloadDone exposto do mesmo jeito
    // que __fireWinKeyCombo/__fireNormalWindowVisibility acima, pra testes
    // disparar o evento sem precisar de um download de verdade.
    onDownloadDone: vi.fn((cb) => {
      window.electronAPI.__fireDownloadDone = (data) => cb(data)
      return () => {}
    }),
    writeFileToClipboard: vi.fn().mockResolvedValue(true),
    // Clipboard LOCAL de imagem -- botão "✂️ Copiar área" (ver
    // finishAreaSelection em LiveSessionWindow.jsx).
    writeClipboardImage: vi.fn().mockResolvedValue({ ok: true }),
  }
})

describe('LiveSessionWindow', () => {
  it('mostra "conectando" até receber os parâmetros da sessão via IPC', () => {
    render(<LiveSessionWindow />)
    expect(screen.getByText(/conectando/i)).toBeInTheDocument()
  })

  // status 'reconnecting' (companion caiu, mas o relay dá uma folga antes
  // de matar a sessão de vez, ver liveSessionRelay.js) precisa de um texto
  // PRÓPRIO -- sem isso caía no mesmo "Conectando..." genérico da conexão
  // inicial, indistinguível de uma sessão nova, em vez de avisar que é uma
  // reconexão de uma sessão já em andamento.
  it('status "reconnecting" mostra "Reconectando à máquina remota...", distinto de "Conectando..."', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('reconnecting') })
    expect(screen.getByText(/Reconectando à máquina remota/i)).toBeInTheDocument()
  })

  // Tela preta (DANIELA-ESC, 23/12/2026): o agent refaz a captura sozinho; se
  // continuar sem imagem, o operador vê o motivo em vez de uma tela preta muda.
  describe('aviso de máquina sem imagem', () => {
    function abrirConectada() {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    }
    const avisar = (msg) => act(() => { lastUseLiveSessionArgs.onCaptureStatus(msg) })

    it.each([
      ['remote-desktop', /não entregou a imagem/i],
      ['disconnected', /fechou a Área de Trabalho Remota/i],
      ['locked', /bloquead/i],
      ['motivo-que-o-painel-nao-conhece', /sem imagem/i],
    ])('motivo %s aparece em texto', (reason, texto) => {
      abrirConectada()
      avisar({ type: 'capture-status', state: 'black', reason })
      expect(screen.getByRole('status')).toHaveTextContent(texto)
    })

    it('some quando a imagem volta e quando a conexão cai', () => {
      abrirConectada()
      avisar({ type: 'capture-status', state: 'black', reason: 'locked' })
      avisar({ type: 'capture-status', state: 'ok' })
      expect(screen.queryByRole('status')).not.toBeInTheDocument()

      avisar({ type: 'capture-status', state: 'failing', reason: 'unknown' })
      expect(screen.getByRole('status')).toBeInTheDocument()
      act(() => { lastUseLiveSessionArgs.onStatusChange('reconnecting') })
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })
  })

  // ── Reconexão persistente através de reboot (status 'waiting-for-machine') ──
  // 17/11/2026, ver project_delirio_acesso_remoto_session_zero na memória --
  // igualar o comportamento da Zamak: a mesma janela acompanha a máquina
  // reiniciando, sem erro visível, reconectando sozinha.
  it('status "waiting-for-machine" mostra "Aguardando a máquina voltar...", distinto de erro', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('waiting-for-machine') })
    expect(screen.getByText(/Aguardando a máquina voltar/i)).toBeInTheDocument()
    expect(screen.queryByText(/Conexão perdida/i)).not.toBeInTheDocument()
  })

  it('"waiting-for-machine": detecta a máquina online, abre sessão nova e chama reconnect()', async () => {
    api.getMachine.mockResolvedValueOnce({ status: 'online' })
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    await act(async () => {
      lastUseLiveSessionArgs.onStatusChange('waiting-for-machine')
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(api.getMachine).toHaveBeenCalledWith('m1')
    expect(api.live.start).toHaveBeenCalledWith('m1', 'normal')
    // a sessão NOVA (sessionId/token do mock de api.live.start) tem que
    // chegar nas props do hook ANTES de reconnect() ser chamado -- senão
    // reconnect() reabriria com o sessionId/token VELHO (inválido, foi
    // isso que causou o 'waiting-for-machine' em primeiro lugar).
    expect(lastUseLiveSessionArgs.sessionId).toBe('s-new')
    expect(lastUseLiveSessionArgs.dashboardToken).toBe('tok-new')
    expect(reconnectMock).toHaveBeenCalled()
  })

  // Agent que sempre recusa o acesso (usuário no console sem companion vivo):
  // sem limite, a janela piscava "Conectado" preta e abria sessões sem fim.
  describe('máquina online que nunca responde', () => {
    async function reabrir(vezes) {
      for (let i = 0; i < vezes; i++) {
        await act(async () => {
          lastUseLiveSessionArgs.onStatusChange('waiting-for-machine')
          for (let k = 0; k < 4; k++) await Promise.resolve()
        })
      }
    }
    beforeEach(() => {
      api.getMachine.mockResolvedValue({ status: 'online' })
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    })
    afterEach(() => { api.getMachine.mockResolvedValue({ status: 'offline' }) })

    it('desiste depois de 5 reaberturas e diz o que houve', async () => {
      await reabrir(8)
      expect(api.live.start).toHaveBeenCalledTimes(5)
      expect(screen.getByRole('status')).toHaveTextContent(/não respondeu/i)
      expect(screen.getByText(/Conexão perdida/i)).toBeInTheDocument()
    })

    it('resposta da máquina zera a contagem', async () => {
      await reabrir(4)
      act(() => { lastUseLiveSessionArgs.onMachineAnswered() })
      await reabrir(4)
      expect(api.live.start).toHaveBeenCalledTimes(8)
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })
  })

  it('"waiting-for-machine": ignora falha transitória de rede no poll e tenta de novo', async () => {
    vi.useFakeTimers()
    try {
      api.getMachine
        .mockRejectedValueOnce(new Error('falha de rede transitória'))
        .mockResolvedValueOnce({ status: 'online' })
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      await act(async () => {
        lastUseLiveSessionArgs.onStatusChange('waiting-for-machine')
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(api.getMachine).toHaveBeenCalledTimes(1) // 1ª falhou

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000) // próximo poll agendado
      })

      expect(api.getMachine).toHaveBeenCalledTimes(2) // tentou de novo, não desistiu na 1ª falha
      expect(api.live.start).toHaveBeenCalledWith('m1', 'normal')
      expect(reconnectMock).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('"waiting-for-machine": estoura o teto de tempo sem a máquina voltar e vira erro de verdade', async () => {
    vi.useFakeTimers()
    try {
      // sempre offline -- nunca acha motivo pra reconectar sozinho.
      api.getMachine.mockResolvedValue({ status: 'offline' })
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      await act(async () => {
        lastUseLiveSessionArgs.onStatusChange('waiting-for-machine')
        await Promise.resolve()
      })
      expect(screen.getByText(/Aguardando a máquina voltar/i)).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(9 * 60 * 1000) // além do teto de ~8min
      })

      expect(screen.getByText(/Conexão perdida/i)).toBeInTheDocument()
      expect(reconnectMock).not.toHaveBeenCalled()
      expect(api.live.start).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('"waiting-for-machine": desmontar a janela cancela o polling (não chama api.live.start mesmo se o poll em voo achar a máquina online depois)', async () => {
    // Promise controlada manualmente -- achado 🟡 do code-reviewer: o
    // teste anterior usava o default 'offline' do mock, então o branch
    // que chama api.live.start nunca seria alcançado mesmo SEM o guard de
    // token, provando nada sobre o cancelamento de verdade. Aqui o poll
    // fica pendurado no await até depois do unmount, e SÓ ENTÃO resolve
    // pra 'online' -- se o guard (currentWaitingTokenRef) não existisse, a
    // asserção abaixo falharia.
    let resolveGetMachine
    api.getMachine.mockReturnValueOnce(new Promise((resolve) => { resolveGetMachine = resolve }))

    const { unmount } = render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { lastUseLiveSessionArgs.onStatusChange('waiting-for-machine') })
    unmount()
    resolveGetMachine({ status: 'online' })

    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })

    expect(api.live.start).not.toHaveBeenCalled()
  })

  // Regressão achada em produção: esta janela é um BrowserWindow/processo
  // separado da janela principal, com sua PRÓPRIA instância do módulo
  // api.js (serverUrl/adminSecret nascem vazios aqui, mesmo configurados
  // na janela principal) — api.live.stop sempre dava 401 ao encerrar,
  // mesmo logo depois de Shadow/Normal terem funcionado (esses passam pelo
  // MachineCard, na janela principal).
  it('carrega serverUrl/adminSecret do config.json ao montar, mesmo antes da sessão chegar', async () => {
    await act(async () => {
      render(<LiveSessionWindow />)
      await Promise.resolve()
    })
    expect(window.electronAPI.getConfig).toHaveBeenCalled()
    expect(setServerUrl).toHaveBeenCalledWith('https://s.example.com')
    expect(setAdminSecret).toHaveBeenCalledWith('secret-xyz')
  })

  it('depois do init, passa mode/sessionId certos pro useLiveSession', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    expect(lastUseLiveSessionArgs.sessionId).toBe('s1')
    expect(lastUseLiveSessionArgs.mode).toBe('normal')
  })

  it('mostra o nome da máquina (não o UUID) no cabeçalho, quando recebido', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', machineName: 'PC-CAIXA-02', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    expect(screen.getByText(/PC-CAIXA-02/)).toBeInTheDocument()
    expect(screen.queryByText(/m1/)).not.toBeInTheDocument()
  })

  it('sem machineName (ex: sessão iniciada antes do rollout), cai pro machineId', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    expect(screen.getByText(/m1/)).toBeInTheDocument()
  })

  it('mode normal: mousedown no canvas chama sendMouseEvent', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    const canvas = screen.getByTestId('live-canvas')
    fireEvent.mouseDown(canvas, { clientX: 10, clientY: 20, button: 0 })
    expect(sendMouseEventMock).toHaveBeenCalledWith('mousedown', 10, 20, 'left')
  })

  // Achado 🟡 do code-reviewer (13/11/2026): durante 'reconnecting'
  // (companion caiu, relay dá uma folga antes de matar a sessão — ver
  // liveSessionRelay.js) o socket dashboard↔servidor continua aberto, só
  // os frames param. Sem este guard, clique/tecla eram mandados de verdade
  // e descartados em silêncio no servidor (companionWs null), sem nenhum
  // feedback ao operador.
  it('mode normal, status "reconnecting": mousedown/keydown NÃO chamam sendMouseEvent/sendKeyEvent', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    act(() => { lastUseLiveSessionArgs.onStatusChange('reconnecting') })

    const canvas = screen.getByTestId('live-canvas')
    fireEvent.mouseDown(canvas, { clientX: 10, clientY: 20, button: 0 })
    fireEvent.mouseMove(canvas, { clientX: 15, clientY: 25 })
    fireEvent.mouseUp(canvas, { clientX: 10, clientY: 20, button: 0 })
    fireEvent.keyDown(window, { key: 'a', keyCode: 65 })

    expect(sendMouseEventMock).not.toHaveBeenCalled()
    expect(sendKeyEventMock).not.toHaveBeenCalledWith('keydown', 65)

    // Volta a 'connected' -- confirma que o guard é só temporário, não
    // trava o input pro resto da sessão.
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    fireEvent.mouseDown(canvas, { clientX: 10, clientY: 20, button: 0 })
    expect(sendMouseEventMock).toHaveBeenCalledWith('mousedown', 10, 20, 'left')
  })

  it('mode shadow: mousedown no canvas NÃO chama sendMouseEvent nem sendKeyEvent', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    const canvas = screen.getByTestId('live-canvas')
    fireEvent.mouseDown(canvas, { clientX: 10, clientY: 20, button: 0 })
    fireEvent.keyDown(window, { key: 'a', keyCode: 65 })
    expect(sendMouseEventMock).not.toHaveBeenCalled()
    expect(sendKeyEventMock).not.toHaveBeenCalled()
  })

  // "✂️ Copiar área" — recorte local do canvas pro clipboard LOCAL (ver
  // finishAreaSelection em LiveSessionWindow.jsx), sem round-trip de rede.
  describe('botão "Copiar área" (clipboard local)', () => {
    function mockCanvasForCrop() {
      // getBoundingClientRect: caixa exibida (CSS) do canvas -- usada tanto
      // pra achar a posição do clique relativa ao canvas quanto pro fator de
      // escala contra canvas.width/height (pixels REAIS).
      vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => {},
      })
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() })
      vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,FAKE')
    }

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('clicar no botão entra em modo seleção e troca o rótulo', () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.click(screen.getByRole('button', { name: /copiar área/i }))
      expect(screen.getByRole('button', { name: /cancelar seleção/i })).toBeInTheDocument()
    })

    it('clicar de novo no botão (modo cancelar) sai da seleção sem recortar nada', () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.click(screen.getByRole('button', { name: /copiar área/i }))
      fireEvent.click(screen.getByRole('button', { name: /cancelar seleção/i }))

      expect(screen.getByRole('button', { name: /copiar área/i })).toBeInTheDocument()
      expect(window.electronAPI.writeClipboardImage).not.toHaveBeenCalled()
    })

    it('arrastar uma área no canvas em modo seleção recorta e escreve no clipboard local -- NÃO encaminha pro remoto', () => {
      mockCanvasForCrop()
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.click(screen.getByRole('button', { name: /copiar área/i }))
      const canvas = screen.getByTestId('live-canvas')
      fireEvent.mouseDown(canvas, { clientX: 10, clientY: 10, button: 0 })
      fireEvent.mouseMove(canvas, { clientX: 60, clientY: 40 })
      fireEvent.mouseUp(canvas, { clientX: 60, clientY: 40, button: 0 })

      expect(sendMouseEventMock).not.toHaveBeenCalled()
      return vi.waitFor(() => {
        expect(window.electronAPI.writeClipboardImage).toHaveBeenCalledWith('data:image/png;base64,FAKE')
        expect(screen.getByText('Área copiada ✓')).toBeInTheDocument()
      })
    })

    it('sai do modo seleção depois de completar o recorte (botão volta a "Copiar área")', async () => {
      mockCanvasForCrop()
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.click(screen.getByRole('button', { name: /copiar área/i }))
      const canvas = screen.getByTestId('live-canvas')
      fireEvent.mouseDown(canvas, { clientX: 10, clientY: 10, button: 0 })
      fireEvent.mouseMove(canvas, { clientX: 60, clientY: 40 })
      fireEvent.mouseUp(canvas, { clientX: 60, clientY: 40, button: 0 })

      await vi.waitFor(() => expect(screen.getByRole('button', { name: /copiar área/i })).toBeInTheDocument())
    })

    it('arrasto minúsculo (clique sem arrastar de verdade, <4px) não copia nada', async () => {
      mockCanvasForCrop()
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.click(screen.getByRole('button', { name: /copiar área/i }))
      const canvas = screen.getByTestId('live-canvas')
      fireEvent.mouseDown(canvas, { clientX: 10, clientY: 10, button: 0 })
      fireEvent.mouseUp(canvas, { clientX: 11, clientY: 11, button: 0 })

      await Promise.resolve()
      expect(window.electronAPI.writeClipboardImage).not.toHaveBeenCalled()
    })

    it('falha do IPC (writeClipboardImage resolve ok:false) mostra "Falha ao copiar área"', async () => {
      mockCanvasForCrop()
      window.electronAPI.writeClipboardImage = vi.fn().mockResolvedValue({ ok: false, error: 'clipboard ocupado' })
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.click(screen.getByRole('button', { name: /copiar área/i }))
      const canvas = screen.getByTestId('live-canvas')
      fireEvent.mouseDown(canvas, { clientX: 10, clientY: 10, button: 0 })
      fireEvent.mouseMove(canvas, { clientX: 60, clientY: 40 })
      fireEvent.mouseUp(canvas, { clientX: 60, clientY: 40, button: 0 })

      await vi.waitFor(() => expect(screen.getByText('Falha ao copiar área')).toBeInTheDocument())
    })

    it('mousemove no canvas durante a seleção NÃO encaminha pro remoto (sendMouseEvent)', () => {
      mockCanvasForCrop()
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.click(screen.getByRole('button', { name: /copiar área/i }))
      const canvas = screen.getByTestId('live-canvas')
      fireEvent.mouseDown(canvas, { clientX: 10, clientY: 10, button: 0 })
      fireEvent.mouseMove(canvas, { clientX: 20, clientY: 20 })
      expect(sendMouseEventMock).not.toHaveBeenCalled()
    })
  })

  // 04/11/2026: tecla Windows era bloqueada de propósito (abria o Menu
  // Iniciar LOCAL e roubava o foco antes do keyup, travando a tecla
  // "pressionada" na máquina remota). 11/11/2026: André especificou 3
  // regras mais finas — (1) nunca em Shadow (já garantido pelo relay,
  // sem mudança aqui), (2) janela minimizada só afeta a máquina local (já
  // garantido pelo SO — janela sem foco não recebe keydown), (3) 2+
  // janelas Normal visíveis ao mesmo tempo = Windows não funciona em
  // NENHUMA, mesmo na que tem foco. Só a tecla Windows tem essa 3ª
  // restrição extra (mouse e demais teclas continuam normais
  // independente de quantas janelas estão abertas).
  it('mode normal: tecla Windows encaminhada quando so 1 janela Normal esta visivel', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { window.electronAPI.__fireNormalWindowVisibility({ visibleNormalCount: 1 }) })

    fireEvent.keyDown(window, { keyCode: 91 })
    fireEvent.keyUp(window, { keyCode: 91 })

    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 91)
    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 91)
  })

  it('mode normal: tecla Windows NAO encaminhada quando 2+ janelas Normal estao visiveis', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { window.electronAPI.__fireNormalWindowVisibility({ visibleNormalCount: 2 }) })

    fireEvent.keyDown(window, { keyCode: 91 })
    fireEvent.keyUp(window, { keyCode: 91 })
    fireEvent.keyDown(window, { keyCode: 92 })
    fireEvent.keyUp(window, { keyCode: 92 })

    expect(sendKeyEventMock).not.toHaveBeenCalled()
  })

  it('mode normal: segurar tecla Windows durante mudanca de contagem ainda manda o keyup (nao trava a tecla remota)', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    // count=1: keydown e forwardado e registrado em heldKeysRef
    act(() => { window.electronAPI.__fireNormalWindowVisibility({ visibleNormalCount: 1 }) })
    fireEvent.keyDown(window, { keyCode: 91 })
    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 91)

    // outra janela Normal abre enquanto a tecla ainda esta fisicamente pressionada
    act(() => { window.electronAPI.__fireNormalWindowVisibility({ visibleNormalCount: 2 }) })

    // soltar a tecla agora -- o keyup TEM que ser mandado mesmo com count=2,
    // porque o keydown correspondente ja foi mandado (fonte da verdade: heldKeysRef)
    fireEvent.keyUp(window, { keyCode: 91 })
    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 91)
  })

  it('mode normal: tecla normal (ex: "a") continua encaminhada mesmo com 2+ janelas Normal visiveis', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { window.electronAPI.__fireNormalWindowVisibility({ visibleNormalCount: 2 }) })

    fireEvent.keyDown(window, { keyCode: 65 })
    fireEvent.keyUp(window, { keyCode: 65 })

    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 65)
    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 65)
  })

  it('mode normal: tecla Windows NAO encaminhada antes de qualquer dado de visibilidade chegar (default seguro)', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    // nem __fireNormalWindowVisibility foi chamado, nem o pull (mockResolvedValue 0) teve tempo de resolver
    fireEvent.keyDown(window, { keyCode: 91 })

    expect(sendKeyEventMock).not.toHaveBeenCalled()
  })

  it('mode normal: tecla Windows funciona so com o pull resolvido, sem nenhum push', async () => {
    window.electronAPI.getNormalWindowVisibility = vi.fn().mockResolvedValue({ visibleNormalCount: 1 })
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    await act(async () => { await Promise.resolve(); await Promise.resolve() })

    fireEvent.keyDown(window, { keyCode: 91 })
    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 91)
  })

  it('mode normal: tecla normal (ex: "a") ainda é encaminhada normalmente', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    fireEvent.keyDown(window, { keyCode: 65 })
    fireEvent.keyUp(window, { keyCode: 65 })

    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 65)
    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 65)
  })

  // winkeyhook (processo nativo separado, ver electron/main.js) manda 1
  // evento por combo detectado -- aditivo ao onKeyDown/regra 3 acima, não
  // depende de visibleNormalCount (o hook só roda com foco, já resolve
  // ambiguidade de janela por construção).
  it('mode normal: winkeyhook "win-tap" manda keydown+keyup de Win pro remoto', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { window.electronAPI.__fireWinKeyCombo('win-tap') })

    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 91)
    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 91)
  })

  it.each([
    ['win+r', 82],
    ['win+e', 69],
    ['win+d', 68],
  ])('mode normal: winkeyhook "%s" manda a sequência Win+tecla completa pro remoto', (combo, vk) => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { window.electronAPI.__fireWinKeyCombo(combo) })

    expect(sendKeyEventMock.mock.calls).toEqual([
      ['keydown', 91],
      ['keydown', vk],
      ['keyup', vk],
      ['keyup', 91],
    ])
  })

  // Win+Shift+S (recorte de tela) precisa do modificador Shift explícito
  // na sequência sintética -- diferente de win+r/e/d acima, que mandam só
  // Win+1 tecla.
  it('mode normal: winkeyhook "win+shift+s" manda Win+Shift+S completo pro remoto', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { window.electronAPI.__fireWinKeyCombo('win+shift+s') })

    expect(sendKeyEventMock.mock.calls).toEqual([
      ['keydown', 91],
      ['keydown', 16],
      ['keydown', 83],
      ['keyup', 83],
      ['keyup', 16],
      ['keyup', 91],
    ])
  })

  it('mode shadow: winkeyhook nunca é escutado (sem controle remoto pra travar)', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    expect(window.electronAPI.onWinKeyCombo).not.toHaveBeenCalled()
  })

  // Ctrl+V é interceptado: nunca encaminha o keydown cru de 'V' (colaria o
  // clipboard da máquina REMOTA) — lê o clipboard LOCAL via electronAPI e
  // manda clipboard-paste, que o companion resolve numa chamada só.
  it('mode normal: Ctrl+V lê o clipboard local e manda sendClipboardPaste, sem encaminhar "V" cru', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    await act(async () => {
      fireEvent.keyDown(window, { keyCode: 86, ctrlKey: true })
      await Promise.resolve()
    })

    expect(window.electronAPI.readClipboardText).toHaveBeenCalled()
    expect(sendClipboardPasteMock).toHaveBeenCalledWith('shutdown /s /t 300')
    expect(sendKeyEventMock).not.toHaveBeenCalledWith('keydown', 86)
  })

  // 3ª via de transferência de arquivo: Ctrl+C num arquivo no Explorer,
  // Ctrl+V na sessão ao vivo -- mesmo caminho do botão/drag (upload pro
  // Blob + sendFileTransfer), NUNCA um paste de teclado no remoto.
  it('Ctrl+V com arquivo copiado no clipboard local sobe o arquivo pro remoto, não chama sendClipboardPaste', async () => {
    window.electronAPI.readClipboardFilePath = vi.fn().mockResolvedValue('C:\\Users\\Andre\\Downloads\\driver.exe')
    window.electronAPI.readLocalFile = vi.fn().mockResolvedValue(new ArrayBuffer(4))
    global.fetch = vi.fn().mockResolvedValue({ ok: true })

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    act(() => { lastUseLiveSessionArgs.onSessionInfo({ remoteUser: 'Loja' }) })

    await act(async () => {
      fireEvent.keyDown(window, { keyCode: 86, ctrlKey: true })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.electronAPI.readLocalFile).toHaveBeenCalledWith('C:\\Users\\Andre\\Downloads\\driver.exe')
    expect(sendFileTransferMock).toHaveBeenCalled()
    expect(window.electronAPI.readClipboardText).not.toHaveBeenCalled()
    expect(sendClipboardPasteMock).not.toHaveBeenCalled()
    expect(sendKeyEventMock).not.toHaveBeenCalledWith('keydown', 86)
  })

  it('Ctrl+V com clipboard local vazio não manda clipboard-paste', async () => {
    window.electronAPI.readClipboardText = vi.fn().mockResolvedValue('')
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    await act(async () => {
      fireEvent.keyDown(window, { keyCode: 86, ctrlKey: true })
      await Promise.resolve()
    })

    expect(sendClipboardPasteMock).not.toHaveBeenCalled()
  })

  // Ctrl+C remoto->local: espelho exato de Ctrl+V (paste local->remoto),
  // só que NUNCA intercepta/bloqueia -- o keydown continua indo pro
  // remoto normal (Explorer da loja copia de verdade), só dispara um
  // efeito colateral a mais (pergunta ao companion o que ficou no
  // clipboard, depois de um delay).
  describe('Ctrl+C remoto->local (clipboard-get-file)', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    it('Ctrl+C continua encaminhado normal pro remoto (keydown real), dispara sendClipboardGetSequence NA HORA (baseline) e sendClipboardGetFile depois do delay', () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.keyDown(window, { keyCode: 67, ctrlKey: true }) // 'C'

      expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 67) // nunca interceptado, ao contrário de Ctrl+V
      expect(sendClipboardGetSequenceMock).toHaveBeenCalledTimes(1) // baseline, na hora, sem esperar o delay
      expect(sendClipboardGetFileMock).not.toHaveBeenCalled() // ainda não passou o delay

      vi.advanceTimersByTime(400)
      expect(sendClipboardGetFileMock).toHaveBeenCalledTimes(1)
    })

    it('Ctrl+C em auto-repeat não dispara um novo sendClipboardGetFile a cada repetição', () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      fireEvent.keyDown(window, { keyCode: 67, ctrlKey: true }) // 1ª vez
      fireEvent.keyDown(window, { keyCode: 67, ctrlKey: true, repeat: true }) // segurando
      fireEvent.keyDown(window, { keyCode: 67, ctrlKey: true, repeat: true })

      vi.advanceTimersByTime(1000)
      expect(sendClipboardGetFileMock).toHaveBeenCalledTimes(1)
    })
  })

  // clipboard-file-result: resposta a sendClipboardGetFile -- fluxo
  // completo Ctrl+C remoto->local, sem fake timers (não precisa, o
  // keydown/delay já foi coberto acima -- aqui o teste simula a resposta
  // chegando direto via lastUseLiveSessionArgs.onClipboardFileResult).
  describe('clipboard-file-result (fluxo completo Ctrl+C remoto->local)', () => {
    it('path vazio (clipboard remoto sem arquivo, ex: copiou texto) não inicia download nenhum', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: '', requestId: 1 })
        await Promise.resolve()
      })

      expect(api.live.getFileDownloadUrl).not.toHaveBeenCalled()
      expect(sendFileDownloadMock).not.toHaveBeenCalled()
    })

    it('message preenchido (falha real de Win32 do lado da loja) mostra erro, não inicia download', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: '', message: 'OpenClipboard falhou', requestId: 1 })
        await Promise.resolve()
      })

      expect(screen.getByText(/OpenClipboard falhou/i)).toBeInTheDocument()
      expect(api.live.getFileDownloadUrl).not.toHaveBeenCalled()
    })

    it('path preenchido: pede download-url, manda sendFileDownload, baixa pra Downloads (sem targetDir) e, ao terminar de verdade, escreve no clipboard local', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\Users\\Loja\\Desktop\\nota.txt', requestId: 1 })
        await Promise.resolve()
      })

      expect(api.live.getFileDownloadUrl).toHaveBeenCalledWith('s1', 'nota.txt')
      expect(sendFileDownloadMock).toHaveBeenCalledWith('C:\\Users\\Loja\\Desktop\\nota.txt', 'https://blob/y?sas-up')

      // Companion termina de subir pro Blob -- Electron baixa SEM targetDir
      // (vai pra Downloads, não navega nenhuma pasta -- diferente do "←
      // Baixar").
      await act(async () => {
        lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(window.electronAPI.downloadFile).toHaveBeenCalledWith('https://blob/y?sas-down')
      expect(window.electronAPI.writeFileToClipboard).not.toHaveBeenCalled() // só depois do download REAL terminar

      // 'download-done' REAL (evento, não a promise aproximada) -- só agora
      // escreve no clipboard local.
      await act(async () => {
        window.electronAPI.__fireDownloadDone({ state: 'completed', filename: 'nota.txt', savePath: 'C:\\Users\\Andre\\Downloads\\nota.txt', url: 'https://blob/y?sas-down' })
        await Promise.resolve()
      })

      expect(window.electronAPI.writeFileToClipboard).toHaveBeenCalledWith('C:\\Users\\Andre\\Downloads\\nota.txt')
      expect(screen.getByText(/Pronto pra colar/i)).toBeInTheDocument()
    })

    // Bug real ao vivo (13/11/2026, ASSBOH): o blob no Azure tem prefixo
    // UUID (blobSas.js, blobName = `${randomUUID()}-${fileName}`), então
    // item.getFilename() do Electron NUNCA bate com o nome limpo que
    // remotePath.split(...).pop() produz aqui -- a correlação tinha que
    // ser por URL (único valor que não passa por nenhuma transformação no
    // meio do caminho), não por filename. Este teste prova exatamente o
    // sintoma real: filename "errado" (com prefixo), url certa -- tem que
    // completar mesmo assim.
    it('download-done com filename prefixado (UUID do blob, Azure) mas URL certa -- completa normalmente (bug real corrigido)', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\Users\\Loja\\Desktop\\Audit.pdf', requestId: 1 })
        await Promise.resolve()
      })
      await act(async () => {
        lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
        await Promise.resolve()
        await Promise.resolve()
      })

      await act(async () => {
        window.electronAPI.__fireDownloadDone({
          state: 'completed',
          filename: 'ef94a9c2-c283-4870-acde-a76b27e5c295-Audit.pdf', // NÃO é "Audit.pdf" -- igual ao bug real
          savePath: 'C:\\Users\\Andre\\Downloads\\ef94a9c2-c283-4870-acde-a76b27e5c295-Audit.pdf',
          url: 'https://blob/y?sas-down',
        })
        await Promise.resolve()
      })

      expect(window.electronAPI.writeFileToClipboard).toHaveBeenCalledWith('C:\\Users\\Andre\\Downloads\\ef94a9c2-c283-4870-acde-a76b27e5c295-Audit.pdf')
      expect(screen.getByText(/Pronto pra colar/i)).toBeInTheDocument()
    })

    it('download-done com URL diferente (download de OUTRA feature concorrente) é ignorado, não completa o fluxo Ctrl+C', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\Users\\Loja\\Desktop\\nota.txt', requestId: 1 })
        await Promise.resolve()
      })
      await act(async () => {
        lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
        await Promise.resolve()
        await Promise.resolve()
      })

      await act(async () => {
        window.electronAPI.__fireDownloadDone({ state: 'completed', filename: 'relatorio-bios-x.pdf', savePath: 'C:\\Users\\Andre\\Downloads\\relatorio-bios-x.pdf', url: 'https://outra-url/relatorio' })
        await Promise.resolve()
      })

      expect(window.electronAPI.writeFileToClipboard).not.toHaveBeenCalled()
    })

    it('download-done com falha (state != completed) mostra erro, destrava, NÃO escreve no clipboard', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\Users\\Loja\\Desktop\\nota.txt', requestId: 1 })
        await Promise.resolve()
      })
      await act(async () => {
        lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
        await Promise.resolve()
        await Promise.resolve()
      })

      await act(async () => {
        window.electronAPI.__fireDownloadDone({ state: 'interrupted', filename: 'nota.txt', savePath: 'C:\\x\\nota.txt', url: 'https://blob/y?sas-down' })
        await Promise.resolve()
      })

      expect(window.electronAPI.writeFileToClipboard).not.toHaveBeenCalled()
      expect(screen.getByText(/error:/i)).toBeInTheDocument()

      // Destravado -- uma 2ª cópia (agora via sendClipboardGetFile de novo)
      // funciona normalmente.
      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\Users\\Loja\\Desktop\\outra.txt', requestId: 2 })
        await Promise.resolve()
      })
      expect(api.live.getFileDownloadUrl).toHaveBeenCalledTimes(2)
    })

    it('2 cópias rápidas (transferringRef ocupado na 2ª) -- só processa 1 por vez', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\a.txt', requestId: 1 })
        await Promise.resolve()
      })
      // 2ª resposta chega enquanto a 1ª transferência ainda está em
      // andamento (isTransferring=true) -- deve ser ignorada em silêncio.
      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\b.txt', requestId: 2 })
        await Promise.resolve()
      })

      expect(api.live.getFileDownloadUrl).toHaveBeenCalledTimes(1)
      expect(api.live.getFileDownloadUrl).toHaveBeenCalledWith('s1', 'a.txt')
    })

    // Achado 🟠 do code-reviewer: sem comparar o sequence, um Ctrl+C que
    // não pegou nada (foco errado, nada selecionado) baixava e colava em
    // silêncio um arquivo VELHO que já estava no clipboard remoto de
    // antes -- sequence igual ao baseline significa "nada mudou".
    it('sequence igual ao baseline (clipboard remoto não mudou) -- ignora, não baixa o arquivo velho', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      act(() => { lastUseLiveSessionArgs.onClipboardSequenceResult({ type: 'clipboard-sequence-result', sequence: 10, requestId: 1 }) })
      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\velho.txt', sequence: 10, requestId: 1 })
        await Promise.resolve()
      })

      expect(api.live.getFileDownloadUrl).not.toHaveBeenCalled()
    })

    it('sequence diferente do baseline (clipboard mudou de verdade) -- baixa normalmente', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      act(() => { lastUseLiveSessionArgs.onClipboardSequenceResult({ type: 'clipboard-sequence-result', sequence: 10, requestId: 1 }) })
      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\novo.txt', sequence: 11, requestId: 1 })
        await Promise.resolve()
      })

      expect(api.live.getFileDownloadUrl).toHaveBeenCalledWith('s1', 'novo.txt')
    })

    // Achado 🟡 do code-reviewer: antes, copiar vários arquivos juntos
    // (só o 1º é baixado) descartava os demais em silêncio.
    it('extraFiles > 0 (vários arquivos copiados juntos) -- mensagem final avisa quantos não foram copiados', async () => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\a.txt', extraFiles: 2, requestId: 1 })
        await Promise.resolve()
      })
      await act(async () => {
        lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
        await Promise.resolve()
        await Promise.resolve()
      })
      await act(async () => {
        window.electronAPI.__fireDownloadDone({ state: 'completed', filename: 'a.txt', savePath: 'C:\\Users\\Andre\\Downloads\\a.txt', url: 'https://blob/y?sas-down' })
        await Promise.resolve()
      })

      expect(screen.getByText(/\+2 não copiado/i)).toBeInTheDocument()
    })

    // Achado 🟠 do code-reviewer: sem rede de segurança, se 'download-done'
    // (evento real) nunca chegasse, a UI travava em "Copiando arquivo da
    // loja..." pra sempre, sem erro visível.
    it('onDownloadDone nunca chega -- depois do timeout, destrava e mostra erro, não trava pra sempre', async () => {
      vi.useFakeTimers()
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\a.txt', requestId: 1 })
        await Promise.resolve()
      })
      await act(async () => {
        lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
        await Promise.resolve()
        await Promise.resolve()
      })

      // onDownloadDone NUNCA chega -- só o timeout.
      await act(async () => { vi.advanceTimersByTime(30000) })

      expect(window.electronAPI.writeFileToClipboard).not.toHaveBeenCalled()
      expect(screen.getByText(/tempo esgotado/i)).toBeInTheDocument()
      vi.useRealTimers()
    })

    // Achado 🟡 do code-reviewer: se o download falhar ANTES da URL
    // resolver (raro, erro de rede pré-request), 'download-done' sai com
    // url:'' -- nunca casa com pendingClipboardDownloadUrlRef (sempre uma
    // SAS real), então cai no mesmo timeout de 30s -- não deveria travar
    // nem crashar, mesmo com esse valor degenerado.
    it('download-done com url vazia (falha antes de resolver) não crasha -- cai no timeout normal', async () => {
      vi.useFakeTimers()
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

      await act(async () => {
        lastUseLiveSessionArgs.onClipboardFileResult({ type: 'clipboard-file-result', path: 'C:\\a.txt', requestId: 1 })
        await Promise.resolve()
      })
      await act(async () => {
        lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
        await Promise.resolve()
        await Promise.resolve()
      })

      await act(async () => {
        window.electronAPI.__fireDownloadDone({ state: 'completed', filename: 'a.txt', savePath: 'C:\\x\\a.txt', url: '' })
        await Promise.resolve()
      })
      expect(window.electronAPI.writeFileToClipboard).not.toHaveBeenCalled() // url vazia nunca bate com a SAS real -- ignorado, não é o evento certo

      await act(async () => { vi.advanceTimersByTime(30000) })

      expect(window.electronAPI.writeFileToClipboard).not.toHaveBeenCalled()
      expect(screen.getByText(/tempo esgotado/i)).toBeInTheDocument()
      vi.useRealTimers()
    })
  })

  // injectClipboardPaste (agent) solta Ctrl no remoto ao final da sequência
  // sintética — se o operador ainda segura Ctrl fisicamente (Ctrl desceu
  // antes de V, keydown já foi mandado), reafirma o keydown de Ctrl pro
  // remoto não ficar dessincronizado do estado local.
  it('Ctrl ainda pressionado localmente ao colar: reafirma keydown de Ctrl depois do paste', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    fireEvent.keyDown(window, { keyCode: 17 }) // Ctrl desce primeiro
    sendKeyEventMock.mockClear()

    await act(async () => {
      fireEvent.keyDown(window, { keyCode: 86, ctrlKey: true })
      await Promise.resolve()
    })

    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 17)
  })

  // 🔴 bug real achado pelo code-reviewer: a versão anterior checava
  // `!e.repeat` DENTRO da condição do if — um evento repeat caía no `if`
  // como falso e seguia pro fluxo normal, encaminhando o keydown cru de 'V'
  // pro remoto (com Ctrl já down lá, isso disparava um Ctrl+V de verdade,
  // colando o clipboard REMOTO — o exato vetor que a interceptação existe
  // pra bloquear). Preventivo: cobre os 2 sintomas, não só "não chamou
  // sendClipboardPaste de novo".
  it('auto-repeat do SO segurando Ctrl+V não dispara paste de novo NEM encaminha o "V" cru', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    await act(async () => {
      fireEvent.keyDown(window, { keyCode: 86, ctrlKey: true, repeat: true })
      await Promise.resolve()
    })

    expect(sendClipboardPasteMock).not.toHaveBeenCalled()
    expect(sendKeyEventMock).not.toHaveBeenCalledWith('keydown', 86)
  })

  // 🟡 achado do code-reviewer: keyup de 'V' nunca foi registrado em
  // heldKeysRef (o keydown foi interceptado) — sem este guard, soltar a
  // tecla física mandaria um keyup órfão pro remoto, sem keydown
  // correspondente nesse canal.
  it('soltar "V" depois de um Ctrl+V interceptado não manda keyup órfão', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    await act(async () => {
      fireEvent.keyDown(window, { keyCode: 86, ctrlKey: true })
      await Promise.resolve()
    })
    sendKeyEventMock.mockClear()

    fireEvent.keyUp(window, { keyCode: 86 })

    expect(sendKeyEventMock).not.toHaveBeenCalledWith('keyup', 86)
  })

  // Defesa em profundidade pro mesmo problema: QUALQUER tecla cujo keyup
  // se perca (não só Windows — perder o foco por qualquer motivo) não
  // pode ficar travada na máquina remota pra sempre. blur/aba escondida
  // soltam tudo que ainda está marcado como pressionado.
  it('perder o foco da janela (blur) solta automaticamente teclas que ainda estavam pressionadas', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    fireEvent.keyDown(window, { keyCode: 17 }) // Ctrl pressionado, keyup nunca chega
    sendKeyEventMock.mockClear()

    fireEvent.blur(window)

    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 17)
  })

  it('aba escondida (visibilitychange) também solta teclas pressionadas', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    fireEvent.keyDown(window, { keyCode: 18 }) // Alt pressionado
    sendKeyEventMock.mockClear()

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    fireEvent(document, new Event('visibilitychange'))

    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 18)
  })

  // Botão manual (⌨️ Liberar teclas travadas): rede de segurança separada
  // do rastreamento automático — cobre qualquer tecla travada que o
  // rastreamento não previu (ex: ficou presa antes desta janela abrir).
  it('mode normal: botão "Liberar teclas travadas" manda keyup pra Win/Ctrl/Alt/Shift', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

    fireEvent.click(screen.getByText('⌨️ Liberar teclas travadas'))

    ;[91, 92, 17, 162, 163, 18, 164, 165, 16, 160, 161].forEach((code) => {
      expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', code)
    })
  })

  it('desmontar o componente com tecla ainda pressionada também solta ela', () => {
    const { unmount } = render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    fireEvent.keyDown(window, { keyCode: 16 }) // Shift pressionado, nunca solto
    sendKeyEventMock.mockClear()

    unmount()

    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 16)
  })

  it('mode shadow: botão "Liberar teclas travadas" não aparece', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    expect(screen.queryByText('⌨️ Liberar teclas travadas')).not.toBeInTheDocument()
  })

  it('mode normal: botão de bloqueio aparece e manda lock-local-input/unlock-local-input', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })

    const button = screen.getByText('🔒 Travar usuário')
    fireEvent.click(button)
    expect(sendInputMock).toHaveBeenCalledWith({ type: 'lock-local-input' })
    expect(screen.getByText('🔓 Destravar usuário')).toBeInTheDocument()

    fireEvent.click(screen.getByText('🔓 Destravar usuário'))
    expect(sendInputMock).toHaveBeenCalledWith({ type: 'unlock-local-input' })
    expect(screen.getByText('🔒 Travar usuário')).toBeInTheDocument()
  })

  // Achado 🟠 do code-reviewer: sendInput (useLiveSession.js) já é no-op se
  // a conexão não estiver aberta, mas o botão continuava clicável e a UI
  // mentia (dizia "travado" sem ter mandado nada de verdade pro companion).
  it('sem conexão (status != connected), o botão de bloqueio fica desabilitado', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    const button = screen.getByText('🔒 Travar usuário')
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(sendInputMock).not.toHaveBeenCalled()
  })

  it('mode shadow: botão de bloqueio de input não aparece (não há controle remoto pra travar)', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    expect(screen.queryByText('🔒 Travar usuário')).not.toBeInTheDocument()
  })

  // Navegador de arquivos dual-pane (FileBrowserModal) -- substitui os
  // campos de caminho digitado. Abre o modal, espera as 2 listagens
  // (local via IPC, remoto via WS simulado), seleciona um arquivo em cada
  // painel e confirma que "Enviar →"/"← Baixar" chamam exatamente o mesmo
  // mecanismo de antes (SAS/Blob), só com o caminho vindo de clique em vez
  // de texto digitado.
  async function openFileBrowserAndWaitListings() {
    await act(async () => {
      fireEvent.click(screen.getByText(/Transferir arquivo/i))
      await Promise.resolve()
      await Promise.resolve()
    })
    // Listagem remota não chega sozinha em teste (não há companion de
    // verdade) -- simula a resposta via WS, mesmo canal de
    // file-transfer-status (onRemoteDirListing, ver useLiveSession.js).
    act(() => {
      lastUseLiveSessionArgs.onRemoteDirListing({
        type: 'remote-dir-listing', path: 'C:\\Users\\Loja\\Desktop',
        entries: [{ name: 'relatorio.pdf', isDir: false, size: 2048 }],
      })
    })
  }

  it('mode normal: navegador de arquivos -- "Enviar →" pede upload-url, sobe pro blob e manda sendFileTransfer com a pasta remota navegada', async () => {
    window.electronAPI.listLocalDir = vi.fn().mockResolvedValue({
      path: 'C:\\Users\\Andre\\Desktop',
      entries: [{ name: 'instalador.exe', isDir: false, size: 8 }],
    })
    window.electronAPI.readLocalFile = vi.fn().mockResolvedValue(new ArrayBuffer(8))
    global.fetch = vi.fn().mockResolvedValue({ ok: true }) // PUT pro blob

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    fireEvent.click(screen.getByTestId('local-pane-entry-instalador.exe'))
    await act(async () => {
      fireEvent.click(screen.getByText('Enviar →'))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(api.live.getFileUploadUrl).toHaveBeenCalledWith('s1', 'instalador.exe', 8)
    expect(global.fetch).toHaveBeenCalledWith('https://blob/x?sas-up', expect.objectContaining({ method: 'PUT' }))
    expect(sendFileTransferMock).toHaveBeenCalledWith('https://blob/x?sas-down', 'instalador.exe', 'C:\\Users\\Loja\\Desktop')
  })

  // Direção contrária (máquina remota -> operador) -- espelho do teste
  // acima, mas sem upload do lado do dashboard: o companion é quem sobe pro
  // Blob (simulado aqui só pela chegada de file-download-done via WS), e
  // quem baixa de fato é o Electron (window.electronAPI.downloadFile),
  // pra pasta do PAINEL LOCAL navegado (não mais sempre Downloads).
  it('mode normal: navegador de arquivos -- "← Baixar" pede download-url, manda sendFileDownload, e baixa via Electron pra pasta local navegada', async () => {
    window.electronAPI.listLocalDir = vi.fn().mockResolvedValue({
      path: 'C:\\Users\\Andre\\Desktop\\Projetos', entries: [],
    })

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    fireEvent.click(screen.getByTestId('remote-pane-entry-relatorio.pdf'))
    await act(async () => {
      fireEvent.click(screen.getByText('← Baixar'))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(api.live.getFileDownloadUrl).toHaveBeenCalledWith('s1', 'relatorio.pdf')
    expect(sendFileDownloadMock).toHaveBeenCalledWith('C:\\Users\\Loja\\Desktop\\relatorio.pdf', 'https://blob/y?sas-up')
    expect(window.electronAPI.downloadFile).not.toHaveBeenCalled() // só depois do companion avisar, não antes

    // Companion termina de subir pro Blob -- só AGORA o Electron baixa de fato.
    await act(async () => {
      lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.electronAPI.downloadFile).toHaveBeenCalledWith('https://blob/y?sas-down', 'C:\\Users\\Andre\\Desktop\\Projetos')
    expect(screen.getByText(/Arquivo baixado/i)).toBeInTheDocument()
  })

  // Achado 🔴 ALTO do code-reviewer (13/11/2026): `window.electronAPI?.downloadFile(url).then()...`
  // encadeado a partir do optional chaining -- se electronAPI faltar
  // (ex: preload ainda não rodou, versão antiga), a cadeia INTEIRA
  // (then/catch/finally) vira undefined e NENHUM callback roda, travando
  // isTransferring=true pra sempre, sem erro visível. Este teste prova que
  // o guard explícito evita exatamente isso.
  it('file-download-done sem window.electronAPI.downloadFile mostra erro e destrava, não trava pra sempre', async () => {
    delete window.electronAPI.downloadFile // simula electronAPI sem esse método

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    fireEvent.click(screen.getByTestId('remote-pane-entry-relatorio.pdf'))
    await act(async () => {
      fireEvent.click(screen.getByText('← Baixar'))
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      lastUseLiveSessionArgs.onFileTransferStatus({ type: 'file-download-done' })
      await Promise.resolve()
    })

    expect(screen.getByText(/error:/i)).toBeInTheDocument()
    // Destravado -- uma 2ª transferência (agora com electronAPI de volta)
    // funciona normalmente, não fica presa em isTransferring pra sempre.
    window.electronAPI.downloadFile = vi.fn().mockResolvedValue(true)
    await openFileBrowserAndWaitListings()
    fireEvent.click(screen.getByTestId('remote-pane-entry-relatorio.pdf'))
    await act(async () => {
      fireEvent.click(screen.getByText('← Baixar'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(api.live.getFileDownloadUrl).toHaveBeenCalledTimes(2)
  })

  // 🔴 bug real encontrado AO VIVO numa loja de verdade (14/11/2026):
  // digitar no campo de caminho do FileBrowserModal (local) também
  // disparava sendKeyEvent pro REMOTO -- cada tecla comum ia pra onde quer
  // que estivesse o foco na máquina da loja (ex: um campo de login de um
  // app travado lá), e Ctrl+V especificamente era interceptado e virava
  // paste no clipboard REMOTO em vez de colar no campo local. fileBrowserOpen
  // suspende TODO o encaminhamento (onKeyDown/onKeyUp/winkeyhook) enquanto
  // o modal (que cobre a tela inteira) está aberto.
  it('FileBrowserModal aberto: tecla comum digitada NÃO é encaminhada pro remoto', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    fireEvent.keyDown(window, { keyCode: 65 })
    fireEvent.keyUp(window, { keyCode: 65 })

    expect(sendKeyEventMock).not.toHaveBeenCalled()
  })

  it('FileBrowserModal aberto: Ctrl+V não vira paste no clipboard remoto (cola no campo local de verdade)', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    await act(async () => {
      fireEvent.keyDown(window, { keyCode: 86, ctrlKey: true })
      await Promise.resolve()
    })

    expect(window.electronAPI.readClipboardText).not.toHaveBeenCalled()
    expect(sendClipboardPasteMock).not.toHaveBeenCalled()
  })

  it('FileBrowserModal aberto: combo Win do winkeyhook (win-tap, win+r etc.) não é encaminhado', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => { window.electronAPI.__fireWinKeyCombo('win-tap') })

    expect(sendKeyEventMock).not.toHaveBeenCalled()
  })

  it('Fechar o FileBrowserModal retoma o encaminhamento normal de teclado', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    fireEvent.click(screen.getByText('Fechar'))

    fireEvent.keyDown(window, { keyCode: 65 })
    fireEvent.keyUp(window, { keyCode: 65 })

    expect(sendKeyEventMock).toHaveBeenCalledWith('keydown', 65)
    expect(sendKeyEventMock).toHaveBeenCalledWith('keyup', 65)
  })

  // Botão "📂" do painel remoto (dialog nativo "Procurar pasta" DE
  // VERDADE, aberto na tela remota -- ver agent/folderpicker_windows.go).
  // 2ª tentativa depois do André rejeitar a 1ª (14/11/2026, "o botão está
  // sem função").
  it('clicar no "📂" do painel remoto chama sendBrowseRemoteFolder e FECHA o modal', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => {
      fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1]) // [0]=local, [1]=remoto
    })

    expect(sendBrowseRemoteFolderMock).toHaveBeenCalledTimes(1)
    // Achado real AO VIVO (14/11/2026, agent v1.9.9 já com o dialog
    // forçado pra frente): o dialog nativo passou a abrir e aparecer no
    // vídeo de verdade, mas o operador nunca via -- o PRÓPRIO
    // FileBrowserModal (overlay full-screen) cobria o vídeo por baixo
    // dele. Fechar o modal aqui expõe o vídeo real (e volta o
    // encaminhamento normal de mouse/teclado, via fileBrowserOpenRef).
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()
  })

  // Enquanto o modal está escondido esperando o dialog remoto, o botão
  // que REABRE manualmente ("📁 Transferir arquivo...", na toolbar fora
  // do modal) precisa ficar desabilitado -- reabrir na mão cobriria o
  // vídeo de novo, escondendo o dialog que o operador está tentando ver.
  it('enquanto aguarda o seletor remoto, o botão "Transferir arquivo..." fica desabilitado', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => {
      fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1])
    })

    expect(screen.getByText('📁 Transferir arquivo...')).toBeDisabled()
  })

  // Round-trip completo: clicar fecha o modal, a resposta real chegando
  // REABRE o modal sozinho (senão o operador ficaria preso olhando o
  // vídeo normal, sem jeito de ver o resultado nem voltar pro navegador
  // de arquivos).
  it('remote-folder-picked REABRE o modal depois de fechado pelo clique', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => {
      fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1])
    })
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()

    act(() => {
      lastUseLiveSessionArgs.onRemoteFolderPickResult({ type: 'remote-folder-picked', path: 'C:\\Users\\Loja\\Documents', requestId: 1 })
    })

    expect(screen.getByTestId('file-browser-modal')).toBeInTheDocument()
    // toHaveBeenLastCalledWith (não só toHaveBeenCalledWith): achado AO
    // VIVO real (14/11/2026, André testando) -- a pasta escolhida nunca
    // "fixava", o painel remoto sempre voltava pro Desktop. Causa: fechar
    // o modal DESMONTA <FileBrowserModal>, reabrir REMONTA -- e o efeito
    // de mount (abaixo) chamava requestRemoteDir('') incondicionalmente
    // de novo, sobrescrevendo de volta pro default LOGO DEPOIS desta
    // navegação pro caminho escolhido. toHaveBeenCalledWith sozinho não
    // pega isso (só confirma que foi chamado alguma vez, não que foi a
    // chamada FINAL) -- é exatamente por isso que esse bug real escapou
    // da rodada de testes anterior.
    expect(sendListRemoteDirMock).toHaveBeenLastCalledWith('C:\\Users\\Loja\\Documents')
  })

  // Achado 🟠 do code-reviewer, mesma rodada: selectedLocal/selectedRemote
  // viviam como useState DENTRO do FileBrowserModal -- desapareciam
  // silenciosamente em TODO desmonte/remonte, inclusive este exato
  // round-trip. Cenário real: operador seleciona um arquivo local pra
  // enviar, clica "📂" remoto pra escolher a pasta de destino, o dialog
  // fecha/reabre, e a seleção local sumia sem aviso -- só "Enviar →"
  // voltava a ficar desabilitado. Subidas pro PAI (LiveSessionWindow.jsx),
  // sobrevivem ao desmonte.
  it('seleção local sobrevive ao round-trip do dialog remoto -- fechar/reabrir não perde o arquivo selecionado', async () => {
    window.electronAPI.listLocalDir = vi.fn().mockResolvedValue({
      path: 'C:\\Users\\Andre\\Desktop',
      entries: [{ name: 'instalador.exe', isDir: false, size: 8 }],
    })
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    fireEvent.click(screen.getByTestId('local-pane-entry-instalador.exe'))
    expect(screen.getByText('Enviar →')).not.toBeDisabled()

    act(() => {
      fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1])
    })
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()

    act(() => {
      lastUseLiveSessionArgs.onRemoteFolderPickResult({ type: 'remote-folder-picked', path: 'C:\\Users\\Loja\\Documents', requestId: 1 })
    })

    expect(screen.getByTestId('file-browser-modal')).toBeInTheDocument()
    expect(screen.getByText('Enviar →')).not.toBeDisabled()
  })

  // Achado 🟠 do code-reviewer, rodada seguinte (o fix acima resolveu a
  // seleção LOCAL sobreviver -- mas a seleção REMOTA sobrevivendo é
  // justamente o risco, não o objetivo): diferente de goUpRemote/
  // navigateRemote/Enter no campo (que sempre passam por goRemoteTo,
  // FileBrowserModal.jsx, o único lugar que já limpa a seleção antes de
  // navegar), handleRemoteFolderPickResult navegava DIRETO via
  // sendListRemoteDirRef, pulando essa limpeza. Com a seleção agora
  // sobrevivendo ao desmonte (propósito do fix acima), uma seleção remota
  // feita ANTES de clicar "📂" ficava pendente -- se a pasta ESCOLHIDA no
  // dialog nativo tivesse um arquivo de MESMO NOME, "← Baixar" chegava
  // habilitado sem o operador ter clicado em nada na listagem nova,
  // baixando o arquivo da pasta ERRADA em silêncio.
  it('escolher uma pasta no dialog remoto LIMPA a seleção remota antiga -- "← Baixar" não fica habilitado à toa mesmo com arquivo de mesmo nome na pasta nova', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings() // entries remotas: [relatorio.pdf]

    fireEvent.click(screen.getByTestId('remote-pane-entry-relatorio.pdf'))
    expect(screen.getByText('← Baixar')).not.toBeDisabled()

    act(() => {
      fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1])
    })
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()

    act(() => {
      // Simula a pasta ESCOLHIDA tendo um arquivo de mesmo nome
      // ("relatorio.pdf") -- remoteListing nem precisa mudar de verdade
      // pro teste provar o ponto: picked navega, mas a listagem em si só
      // atualiza quando a resposta de list-remote-dir chegar depois.
      lastUseLiveSessionArgs.onRemoteFolderPickResult({ type: 'remote-folder-picked', path: 'C:\\Users\\Loja\\Documents', requestId: 1 })
    })

    expect(screen.getByTestId('file-browser-modal')).toBeInTheDocument()
    expect(screen.getByText('← Baixar')).toBeDisabled()
  })

  // Achado 🟡 do code-reviewer, mesma rodada: usar "já existe listagem"
  // (nullness) como sinal de "não busca o default de novo" também afetava
  // a reabertura MANUAL pela toolbar (depois de "Fechar") -- passaria a
  // resumir a última pasta em vez do default, mudança de comportamento
  // não pedida no escopo do fix do dialog remoto. preserveListing
  // explícito (false neste caminho) garante que abrir manualmente sempre
  // busca o default de novo, como sempre foi.
  it('reabrir manualmente pela toolbar (depois de "Fechar") busca o default de novo, mesmo já tendo navegado antes', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    const input = screen.getByTestId('remote-pane-path-input')
    fireEvent.change(input, { target: { value: 'C:\\Outra' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    sendListRemoteDirMock.mockClear()

    fireEvent.click(screen.getByText('Fechar'))
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()

    act(() => {
      fireEvent.click(screen.getByText('📁 Transferir arquivo...'))
    })

    expect(sendListRemoteDirMock).toHaveBeenCalledWith('')
  })

  // Achado 🟠 do code-reviewer, rodada seguinte (mesma classe do achado de
  // handleRemoteFolderPickResult, mas por OUTRO caminho): fechar
  // manualmente ("Fechar") e reabrir pela toolbar busca o default de novo
  // (teste acima), mas o mount effect só resetava localListing/
  // remoteListing -- NÃO a seleção, que agora vive no PAI e sobrevive ao
  // desmonte. Se a listagem nova (mesmo que ainda não tenha respondido de
  // verdade, como neste teste) tiver um arquivo de MESMO NOME da seleção
  // antiga, "← Baixar" chegava habilitado sem o operador clicar em nada.
  it('fechar com uma seleção e reabrir manualmente LIMPA a seleção -- "← Baixar" não fica habilitado à toa', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings() // entries remotas: [relatorio.pdf]

    fireEvent.click(screen.getByTestId('remote-pane-entry-relatorio.pdf'))
    expect(screen.getByText('← Baixar')).not.toBeDisabled()

    fireEvent.click(screen.getByText('Fechar'))
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()

    act(() => {
      fireEvent.click(screen.getByText('📁 Transferir arquivo...'))
    })

    expect(screen.getByTestId('file-browser-modal')).toBeInTheDocument()
    expect(screen.getByText('← Baixar')).toBeDisabled()
  })

  it('remote-folder-picked navega pro caminho escolhido (chama sendListRemoteDir)', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => {
      lastUseLiveSessionArgs.onRemoteFolderPickResult({ type: 'remote-folder-picked', path: 'C:\\Users\\Loja\\Documents', requestId: 1 })
    })

    expect(sendListRemoteDirMock).toHaveBeenCalledWith('C:\\Users\\Loja\\Documents')
  })

  // remote-folder-pick-cancelled: operador fechou/cancelou o dialog --
  // não é erro, fica onde já estava (mesmo comportamento do "📂" local).
  it('remote-folder-pick-cancelled não navega nem mostra erro', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()
    sendListRemoteDirMock.mockClear() // limpa a chamada do mount (requestRemoteDir(''))

    act(() => {
      lastUseLiveSessionArgs.onRemoteFolderPickResult({ type: 'remote-folder-pick-cancelled', requestId: 1 })
    })

    expect(sendListRemoteDirMock).not.toHaveBeenCalled()
    expect(screen.queryByText(/error:/i)).not.toBeInTheDocument()
  })

  // remote-folder-pick-error: mostra no PAINEL REMOTO (não no rodapé, que
  // fica escondido atrás do FileBrowserModal full-screen enquanto ele
  // está aberto).
  it('remote-folder-pick-error mostra a mensagem no painel remoto do navegador de arquivos', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()
    sendListRemoteDirMock.mockClear() // limpa a chamada do mount (requestRemoteDir(''))

    act(() => {
      lastUseLiveSessionArgs.onRemoteFolderPickResult({ type: 'remote-folder-pick-error', message: 'falha no dialog', requestId: 1 })
    })

    expect(sendListRemoteDirMock).not.toHaveBeenCalled()
    expect(screen.getByText(/falha no dialog/i)).toBeInTheDocument()
  })

  // Rede de segurança: companion nunca responde (sessão caiu, agent
  // antigo sem suporte ao comando) -- botão não pode ficar "⏳" pra
  // sempre.
  it('browse-remote-folder sem resposta destrava sozinho depois do timeout', async () => {
    vi.useFakeTimers()
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => {
      fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1])
    })
    // Modal fechado enquanto aguarda (ver teste "FECHA o modal" acima) --
    // o indicativo de espera agora é o botão da TOOLBAR, não mais um
    // botão dentro do modal (que nem está renderizado nesse momento).
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()
    expect(screen.getByText('📁 Transferir arquivo...')).toBeDisabled()

    act(() => { vi.advanceTimersByTime(2 * 60 * 1000) })

    // Timeout REABRE o modal (senão o erro ficaria escondido pra sempre
    // até o operador reabrir manualmente) e mostra o erro dentro dele.
    expect(screen.getByTestId('file-browser-modal')).toBeInTheDocument()
    expect(screen.getByText(/não respondeu a tempo/i)).toBeInTheDocument()
    expect(screen.getByText('📁 Transferir arquivo...')).not.toBeDisabled()
    // Achado 🟠 do code-reviewer: o timeout tem que desarmar a correlação
    // de requestId (abandonBrowseRemoteFolder) -- senão uma resposta real
    // chegando depois ainda navegaria o painel remoto sozinho.
    expect(abandonBrowseRemoteFolderMock).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  // Achado 🟠 do code-reviewer: browsingRemote só era liberado pela
  // resposta real ou pelo timeout de 2min -- se a sessão caísse de vez
  // (status 'error', o único que useLiveSession.js manda quando o
  // servidor recusou de propósito e NUNCA MAIS reconecta) no meio da
  // espera, o operador ficava preso até o timeout inteiro estourar, sem
  // necessidade -- nenhuma resposta viria nunca.
  it('status "error" enquanto aguarda o seletor remoto recupera na hora, sem esperar o timeout', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => {
      fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1])
    })
    expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()

    act(() => { lastUseLiveSessionArgs.onStatusChange('error') })

    expect(screen.getByTestId('file-browser-modal')).toBeInTheDocument()
    expect(screen.getByText(/conexão.*encerrada/i)).toBeInTheDocument()
    expect(abandonBrowseRemoteFolderMock).toHaveBeenCalledTimes(1)
  })

  // Achado 🟡 do code-reviewer: depois do watcher acima reabrir o modal
  // numa sessão MORTA (status 'error', nunca reconecta), o botão "📂"
  // remoto (dentro do modal, disabled só por browsingRemote) ficava
  // clicável de novo -- clicar mandava sendBrowseRemoteFolder pro WS já
  // fechado (no-op silencioso) e o MESMO watcher disparava de novo no
  // commit seguinte, fechando+reabrindo o modal num flicker instantâneo
  // a cada clique.
  it('clicar no "📂" remoto numa sessão já morta (status error) não faz nada -- sem flicker', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    await openFileBrowserAndWaitListings()

    act(() => { fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1]) })
    act(() => { lastUseLiveSessionArgs.onStatusChange('error') }) // watcher já recuperou, reabriu o modal

    // 2º achado 🟡 do code-reviewer, mesma rodada: o botão ficava com
    // APARÊNCIA normal/clicável (disabled só olhava browsingRemote, que já
    // tinha voltado a false) -- o clique virava no-op silencioso em vez de
    // simplesmente não poder ser clicado. Verificado ANTES do clique de
    // novo abaixo, pra provar que é o atributo disabled, não só o handler.
    expect(screen.getAllByTitle(/Procurar pasta|Sem conexão/)[1]).toBeDisabled()

    sendBrowseRemoteFolderMock.mockClear()
    abandonBrowseRemoteFolderMock.mockClear()

    act(() => {
      fireEvent.click(screen.getAllByTitle(/Procurar pasta|Sem conexão/)[1]) // sessão ainda "error" -- clica de novo
    })

    expect(sendBrowseRemoteFolderMock).not.toHaveBeenCalled()
    expect(abandonBrowseRemoteFolderMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('file-browser-modal')).toBeInTheDocument() // continua aberto, sem flicker
  })

  // Mesmo achado, caso mais comum: blip transitório ('reconnecting'/
  // 'disconnected') com o modal já aberto e NADA sendo aguardado
  // (browsingRemote nunca foi true) -- antes deste fix o botão continuava
  // com aparência normal/clicável durante a queda de conexão inteira.
  it.each(['reconnecting', 'disconnected', 'error'])(
    'botão "📂" remoto fica desabilitado (visualmente) enquanto status for "%s", mesmo sem estar aguardando seletor',
    async (disconnectedStatus) => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
      await openFileBrowserAndWaitListings()

      expect(screen.getAllByTitle('Procurar pasta...')[1]).not.toBeDisabled()

      act(() => { lastUseLiveSessionArgs.onStatusChange(disconnectedStatus) })

      expect(screen.getAllByTitle(/Procurar pasta|Sem conexão/)[1]).toBeDisabled()
    },
  )

  // 'reconnecting'/'disconnected' são blips comuns (rede de loja
  // instável) que o próprio hook já tenta reconectar sozinho com
  // backoff -- reagir a esses na hora cancelaria o seletor remoto à toa
  // numa queda de 1-2s que se resolveria sozinha. Só o timeout de 2min
  // (já testado acima) cobre esses casos, de propósito.
  it.each(['reconnecting', 'disconnected'])(
    'status "%s" enquanto aguarda o seletor remoto NÃO recupera na hora (blip comum, deixa o timeout cuidar)',
    async (transientStatus) => {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
      act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
      await openFileBrowserAndWaitListings()

      act(() => {
        fireEvent.click(screen.getAllByTitle('Procurar pasta...')[1])
      })
      expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()

      act(() => { lastUseLiveSessionArgs.onStatusChange(transientStatus) })

      expect(screen.queryByTestId('file-browser-modal')).not.toBeInTheDocument()
      expect(abandonBrowseRemoteFolderMock).not.toHaveBeenCalled()
    },
  )

  it('mode shadow: botão "Transferir arquivo..." não aparece (não há controle remoto)', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    expect(screen.queryByText(/Transferir arquivo/i)).not.toBeInTheDocument()
  })

  // Achado real (13/11/2026): preventDefault() sozinho no dragover não é
  // suficiente pra um arquivo vindo do Explorer (drag OLE nativo do SO,
  // diferente de um drag interno da página) -- sem setar dropEffect, o
  // Windows nunca deixa o 'drop' nem disparar, cursor mostra bloqueado
  // sobre a janela inteira. André relatou exatamente isso ("nem consegue
  // entrar no frame", nas duas direções).
  it('dragover e dragenter setam dataTransfer.dropEffect = "copy" quando o drag carrega arquivo (drag OLE do Explorer precisa disso)', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    const dropZone = screen.getByTestId('live-session-dropzone')
    const dataTransferOver = { dropEffect: 'none', types: ['Files'] }
    fireEvent.dragOver(dropZone, { dataTransfer: dataTransferOver })
    expect(dataTransferOver.dropEffect).toBe('copy')

    const dataTransferEnter = { dropEffect: 'none', types: ['Files'] }
    fireEvent.dragEnter(dropZone, { dataTransfer: dataTransferEnter })
    expect(dataTransferEnter.dropEffect).toBe('copy')
  })

  // Achado do code-reviewer: setar dropEffect incondicionalmente faria
  // QUALQUER drag sobre a janela (texto selecionado, imagem de outra
  // página) mostrar o cursor de "copiar", mesmo sem ser um arquivo —
  // handleDrop só lê e.dataTransfer.files, nunca faz nada com esse drag.
  it('dragover NÃO seta dropEffect quando o drag não é de arquivo (ex: texto selecionado)', () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    const dropZone = screen.getByTestId('live-session-dropzone')
    const dataTransferOver = { dropEffect: 'none', types: ['text/plain'] }
    fireEvent.dragOver(dropZone, { dataTransfer: dataTransferOver })
    expect(dataTransferOver.dropEffect).toBe('none')
  })

  it('mode normal: soltar arquivo na janela usa webUtils.getPathForFile e chama sendLocalFileToRemote', async () => {
    window.electronAPI.getPathForFile = vi.fn().mockResolvedValue('C:\\Users\\Andre\\Downloads\\driver.exe')
    window.electronAPI.readLocalFile = vi.fn().mockResolvedValue(new ArrayBuffer(4))
    global.fetch = vi.fn().mockResolvedValue({ ok: true })

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    act(() => { lastUseLiveSessionArgs.onSessionInfo({ remoteUser: 'Loja' }) })

    const dropZone = screen.getByTestId('live-session-dropzone')
    const file = new File(['conteudo'], 'driver.exe', { type: 'application/octet-stream' })

    await act(async () => {
      fireEvent.drop(dropZone, { dataTransfer: { files: [file] } })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.electronAPI.getPathForFile).toHaveBeenCalledWith(file)
    expect(window.electronAPI.readLocalFile).toHaveBeenCalledWith('C:\\Users\\Andre\\Downloads\\driver.exe')
    // session-info (username real do companion) vira o destino default --
    // drop/Ctrl+V não passam pelo navegador de arquivos, então dependem
    // deste fallback (ver defaultDestDir em LiveSessionWindow.jsx).
    expect(sendFileTransferMock).toHaveBeenCalledWith(expect.any(String), 'driver.exe', 'C:\\Users\\Loja\\Desktop')
  })

  // 🟠 bug real achado pelo code-reviewer (14/11/2026), mesma classe do fix
  // de teclado acima: o FileBrowserModal é filho da MESMA div dropzone
  // (onDrop/onDragOver ficam na raiz, sem condicional por fileBrowserOpen),
  // então um drop sobre o modal aberto borbulhava até handleDrop e subia um
  // arquivo de verdade pro Desktop da LOJA (defaultDestDir), ignorando a
  // pasta navegada no painel remoto e contradizendo "nada é encaminhado
  // pro remoto enquanto o modal está aberto".
  it('FileBrowserModal aberto: soltar arquivo na janela NÃO sobe nada pro remoto', async () => {
    window.electronAPI.getPathForFile = vi.fn().mockResolvedValue('C:\\Users\\Andre\\Downloads\\driver.exe')
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    act(() => { lastUseLiveSessionArgs.onSessionInfo({ remoteUser: 'Loja' }) })
    await openFileBrowserAndWaitListings()

    const dropZone = screen.getByTestId('live-session-dropzone')
    const file = new File(['conteudo'], 'driver.exe', { type: 'application/octet-stream' })
    await act(async () => {
      fireEvent.drop(dropZone, { dataTransfer: { files: [file] } })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.electronAPI.getPathForFile).not.toHaveBeenCalled()
    expect(sendFileTransferMock).not.toHaveBeenCalled()
  })

  // Antes desta sessão, destino sem resposta nenhuma (nem navegado, nem
  // session-info chegado) virava silenciosamente "C:\Users\Loja\Desktop" --
  // agora recusa o envio em vez de mandar um caminho provavelmente errado
  // sem o operador saber.
  it('mode normal: soltar arquivo sem session-info nem destino, recusa o envio em vez de adivinhar o caminho', async () => {
    window.electronAPI.getPathForFile = vi.fn().mockResolvedValue('C:\\x\\a.txt')
    window.electronAPI.readLocalFile = vi.fn().mockResolvedValue(new ArrayBuffer(1))
    global.fetch = vi.fn().mockResolvedValue({ ok: true })

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    // nunca chama onSessionInfo

    const dropZone = screen.getByTestId('live-session-dropzone')
    const file = new File(['x'], 'a.txt', { type: 'text/plain' })
    await act(async () => {
      fireEvent.drop(dropZone, { dataTransfer: { files: [file] } })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.electronAPI.readLocalFile).not.toHaveBeenCalled()
    expect(sendFileTransferMock).not.toHaveBeenCalled()
    expect(screen.getByText(/confirme o caminho/i)).toBeInTheDocument()
  })

  // Achado pelo code-reviewer: sem isso, um drop com a sessao desconectada
  // subia o arquivo pro Blob, chamava sendFileTransfer (que vira no-op
  // silencioso no WS fechado) e nunca recebia file-transfer-done/-error --
  // isTransferring ficava travado em true pra sempre, sem nenhum jeito de
  // tentar de novo exceto fechando a janela inteira.
  it('mode normal, sessao desconectada: soltar arquivo nao sobe pro blob nem trava isTransferring', async () => {
    window.electronAPI.getPathForFile = vi.fn().mockResolvedValue('C:\\Users\\Andre\\Downloads\\driver.exe')
    window.electronAPI.readLocalFile = vi.fn().mockResolvedValue(new ArrayBuffer(4))
    global.fetch = vi.fn().mockResolvedValue({ ok: true })

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'normal', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    // nunca chama onStatusChange('connected') -- status fica 'connecting'

    const dropZone = screen.getByTestId('live-session-dropzone')
    const file = new File(['conteudo'], 'driver.exe', { type: 'application/octet-stream' })

    await act(async () => {
      fireEvent.drop(dropZone, { dataTransfer: { files: [file] } })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.electronAPI.readLocalFile).not.toHaveBeenCalled()
    expect(global.fetch).not.toHaveBeenCalled()
    expect(sendFileTransferMock).not.toHaveBeenCalled()
    expect(screen.getByText(/sem conexão/i)).toBeInTheDocument()

    // confirma que nao travou: uma 2a tentativa, agora conectada, funciona
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    act(() => { lastUseLiveSessionArgs.onSessionInfo({ remoteUser: 'Loja' }) })
    await act(async () => {
      fireEvent.drop(dropZone, { dataTransfer: { files: [file] } })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(window.electronAPI.readLocalFile).toHaveBeenCalledWith('C:\\Users\\Andre\\Downloads\\driver.exe')
  })


  it('ao receber live-session-cleanup-and-close, para, avisa o servidor e chama cleanupDone', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    const cleanupCb = window.electronAPI.onCleanupAndClose.mock.calls[0][0]
    await act(async () => { await cleanupCb() })
    expect(api.live.stop).toHaveBeenCalledWith('s1', false)
    expect(window.electronAPI.cleanupDone).toHaveBeenCalled()
  })

  // Regressão achada na revisão cross-cutting: sem o try/catch em
  // stopRecordingIfActive, uma falha do ffmpeg (convertRecording rejeitado)
  // travava endSession pra sempre — fechar a janela com gravação ativa
  // parecia simplesmente não fazer nada.
  it('se converter a gravação falhar, ainda chama api.live.stop e cleanupDone (não trava o encerramento)', async () => {
    let recorderInstance
    HTMLCanvasElement.prototype.captureStream = vi.fn(() => ({}))
    global.MediaRecorder = vi.fn(function FakeMediaRecorder() {
      recorderInstance = this
      this.start = vi.fn()
      this.stop = vi.fn(() => { this.onstop?.() })
    })
    window.electronAPI.convertRecording = vi.fn().mockRejectedValue(new Error('ffmpeg falhou'))

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })
    expect(recorderInstance.start).toHaveBeenCalled()

    await act(async () => { await fireCleanupAndClose() })

    expect(recorderInstance.stop).toHaveBeenCalled()
    expect(window.electronAPI.convertRecording).toHaveBeenCalled()
    expect(api.live.stop).toHaveBeenCalledWith('s1', true)
    expect(window.electronAPI.cleanupDone).toHaveBeenCalled()
  })

  // Regressão achada na revisão cross-cutting: 2 chamadas de cleanup quase
  // juntas (ex: o IPC de cleanup disparando de novo antes da 1ª terminar)
  // chamavam api.live.stop 2x pra mesma sessão — compartilham a mesma
  // promise de endSession.
  it('2 chamadas de cleanup quase juntas só chamam api.live.stop 1x', async () => {
    let resolveStop
    api.live.stop.mockImplementation(() => new Promise((resolve) => { resolveStop = resolve }))

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    let cleanupPromise1, cleanupPromise2
    await act(async () => {
      cleanupPromise1 = fireCleanupAndClose() // dispara endSession, ainda não resolveu
      cleanupPromise2 = fireCleanupAndClose() // chamada concorrente, enquanto a 1ª ainda está em voo
      // deixa o microtask chain de endSession (await stopRecordingIfActive)
      // avançar até de fato chamar api.live.stop, pra resolveStop existir.
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      resolveStop({ ok: true })
      await cleanupPromise1
      await cleanupPromise2
    })

    expect(api.live.stop).toHaveBeenCalledTimes(1)
    api.live.stop.mockResolvedValue({ ok: true }) // restaura o default pros próximos testes
  })

  // Regressão achada na VERIFICAÇÃO do fix anterior (não no fix original):
  // sem resetar endSessionPromiseRef/ending em caso de falha, uma rejeição
  // de api.live.stop (erro de rede) deixava a promise compartilhada
  // cacheada pra sempre — o encerramento ficava travado permanentemente,
  // sem nenhuma tentativa nova possível.
  // reportCleanupFailed avisa o main process pra resetar __cleanupStarted —
  // sem isso, um 2º X da janela não reenviaria 'live-session-cleanup-and-close'
  // (achado 🔴 na revisão: a única tentativa real ficava a única, a janela
  // travava até o timeout de 15s fechar sem nunca avisar o servidor).
  it('falha ao encerrar mostra o erro, não fecha a janela, avisa o main process, e uma 2ª tentativa funciona', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    api.live.stop.mockRejectedValueOnce(new Error('rede indisponível'))

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    await act(async () => { await fireCleanupAndClose() })

    expect(consoleErrorSpy).toHaveBeenCalledWith('Falha ao encerrar sessão ao vivo:', expect.any(Error))
    expect(screen.getByText(/rede indisponível/)).toBeInTheDocument()
    expect(window.electronAPI.reportCleanupFailed).toHaveBeenCalled()
    expect(screen.getByText('⏺ Gravar')).not.toBeDisabled()
    expect(window.electronAPI.cleanupDone).not.toHaveBeenCalled()

    api.live.stop.mockResolvedValueOnce({ ok: true })
    await act(async () => { await fireCleanupAndClose() })

    expect(api.live.stop).toHaveBeenCalledTimes(2)
    expect(window.electronAPI.cleanupDone).toHaveBeenCalled()
    consoleErrorSpy.mockRestore()
  })

  // Regressão achada na 3ª rodada de verificação (não na 2ª): wasRecording
  // era recalculado de mediaRecorderRef.current em cada tentativa, mas
  // stopRecordingIfActive já zera essa ref antes de api.live.stop poder
  // falhar — numa 2ª tentativa (depois de uma 1ª falha de rede), o
  // `recorded` mandado ao servidor vinha errado (false), mesmo com a
  // gravação de verdade feita e salva no disco do operador.
  it('retry depois de falha de rede ainda manda recorded=true se gravou', async () => {
    let recorderInstance
    HTMLCanvasElement.prototype.captureStream = vi.fn(() => ({}))
    global.MediaRecorder = vi.fn(function FakeMediaRecorder() {
      recorderInstance = this
      this.start = vi.fn()
      this.stop = vi.fn(() => { this.onstop?.() })
    })
    api.live.stop.mockRejectedValueOnce(new Error('rede indisponível'))

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })
    expect(recorderInstance.start).toHaveBeenCalled()

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await act(async () => { await fireCleanupAndClose() }) // 1ª tentativa, falha
    expect(consoleErrorSpy).toHaveBeenCalled()

    api.live.stop.mockResolvedValueOnce({ ok: true })
    await act(async () => { await fireCleanupAndClose() }) // 2ª tentativa, sucesso

    expect(api.live.stop).toHaveBeenNthCalledWith(2, 's1', true)
    consoleErrorSpy.mockRestore()
  })

  // Regressão achada na 4ª rodada de verificação: wasRecordingRef só era
  // setado dentro de endSession (derivado de mediaRecorderRef.current) — se
  // o operador parasse a gravação manualmente (⏹) ANTES de clicar "Encerrar
  // sessão", mediaRecorderRef já estaria null quando endSession rodasse, e
  // recorded=false seria mandado ao servidor mesmo com o .mp4 real já salvo.
  it('parar a gravação manualmente antes de encerrar ainda manda recorded=true', async () => {
    let recorderInstance
    HTMLCanvasElement.prototype.captureStream = vi.fn(() => ({}))
    global.MediaRecorder = vi.fn(function FakeMediaRecorder() {
      recorderInstance = this
      this.start = vi.fn()
      this.stop = vi.fn(() => { this.onstop?.() })
    })

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })
    expect(recorderInstance.start).toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByText('⏹ Parar gravação')) // para ANTES de encerrar
    })
    expect(recorderInstance.stop).toHaveBeenCalled()

    await act(async () => { await fireCleanupAndClose() }) // sem gravar de novo

    expect(api.live.stop).toHaveBeenCalledWith('s1', true)
  })

  // Regressão achada na 5ª rodada de verificação (🔴 CRÍTICO): parar a
  // gravação manualmente e fechar a janela em seguida, ANTES da conversão
  // (ffmpeg + dialog de salvar) terminar, fazia endSession ver
  // mediaRecorderRef já null (zerado sincronamente pela parada manual) e
  // seguir direto pra api.live.stop/cleanupDone — fechando a janela com a
  // conversão da 1ª chamada ainda rodando contra ela. stopRecordingIfActive
  // agora compartilha a mesma promise entre as 2 chamadas.
  it('parar manualmente + fechar a janela rápido espera a conversão terminar antes de api.live.stop', async () => {
    HTMLCanvasElement.prototype.captureStream = vi.fn(() => ({}))
    global.MediaRecorder = vi.fn(function FakeMediaRecorder() {
      this.start = vi.fn()
      this.stop = vi.fn(() => { this.onstop?.() })
    })
    let resolveConvert
    window.electronAPI.convertRecording = vi.fn(() => new Promise((resolve) => { resolveConvert = resolve }))

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })

    await act(async () => {
      fireEvent.click(screen.getByText('⏹ Parar gravação')) // dispara a conversão, ainda não resolveu
      fireCleanupAndClose() // fecha a janela quase junto, antes da conversão terminar
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(api.live.stop).not.toHaveBeenCalled() // ainda esperando a mesma conversão
    expect(window.electronAPI.cleanupDone).not.toHaveBeenCalled()

    await act(async () => {
      resolveConvert({ saved: true })
    })

    expect(api.live.stop).toHaveBeenCalledWith('s1', true)
    expect(window.electronAPI.cleanupDone).toHaveBeenCalled()
  })

  // Regressão achada na 6ª rodada de verificação (🔴 CRÍTICO): checar
  // stoppingRef.current ANTES de mediaRecorderRef.current fazia uma 2ª
  // gravação (B), começada enquanto a conversão de uma 1ª (A) ainda está
  // rodando, nunca ser parada de verdade — stopRecordingIfActive devolvia
  // a promise velha de A sem nunca chamar recorder.stop() em B, perdendo B
  // em silêncio. A ordem certa: recorder.stop() de quem está ativo agora
  // roda na hora; só a conversão é que fica na fila atrás da anterior.
  it('gravação B não é perdida se começar enquanto a conversão de A ainda está rodando', async () => {
    const recorders = []
    HTMLCanvasElement.prototype.captureStream = vi.fn(() => ({}))
    global.MediaRecorder = vi.fn(function FakeMediaRecorder() {
      recorders.push(this)
      this.start = vi.fn()
      this.stop = vi.fn(() => { this.onstop?.() })
    })
    let resolveConvertA
    window.electronAPI.convertRecording = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveConvertA = resolve }))
      .mockResolvedValueOnce({ saved: true })

    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

    // Grava e para A — conversão de A fica pendente (resolveConvertA nunca chamado ainda)
    act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })
    await act(async () => {
      fireEvent.click(screen.getByText('⏹ Parar gravação'))
    })
    expect(recorders).toHaveLength(1)
    expect(recorders[0].stop).toHaveBeenCalled()

    // Grava B enquanto a conversão de A ainda está em voo, e para B também
    act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })
    expect(recorders).toHaveLength(2)
    await act(async () => {
      fireEvent.click(screen.getByText('⏹ Parar gravação'))
    })

    // B precisa ter sido parado DE VERDADE, não ignorado por causa da fila de A
    expect(recorders[1].stop).toHaveBeenCalled()

    // Resolve a conversão de A — a de B deve rodar em seguida, sequencial
    await act(async () => {
      resolveConvertA({ saved: true })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.electronAPI.convertRecording).toHaveBeenCalledTimes(2)
  })

  // Regressão achada na 7ª rodada de verificação (🟠 ALTO): o try/catch
  // dentro de convertThisRecording cobria só convertRecording, não
  // new Blob(...)/blob.arrayBuffer() — uma falha ali rejeitava a promise
  // encadeada sem handler, envenenando a fila inteira (qualquer gravação
  // enfileirada atrás nunca rodava).
  it('falha ao ler o blob da gravação A não envenena a fila — gravação B seguinte ainda roda', async () => {
    const recorders = []
    HTMLCanvasElement.prototype.captureStream = vi.fn(() => ({}))
    global.MediaRecorder = vi.fn(function FakeMediaRecorder() {
      recorders.push(this)
      this.start = vi.fn()
      this.stop = vi.fn(() => { this.onstop?.() })
    })
    const originalArrayBuffer = Blob.prototype.arrayBuffer
    let blobCallCount = 0
    Blob.prototype.arrayBuffer = vi.fn(function () {
      blobCallCount++
      if (blobCallCount === 1) return Promise.reject(new Error('falha ao ler blob'))
      return originalArrayBuffer.call(this)
    })

    try {
      render(<LiveSessionWindow />)
      fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })

      // Grava e para A — blob.arrayBuffer() falha, antes de chegar em convertRecording
      act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })
      await act(async () => {
        fireEvent.click(screen.getByText('⏹ Parar gravação'))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByText(/falha ao ler blob/)).toBeInTheDocument()

      // Grava e para B — tem que rodar normal, não travado pela falha de A
      act(() => { fireEvent.click(screen.getByText('⏺ Gravar')) })
      await act(async () => {
        fireEvent.click(screen.getByText('⏹ Parar gravação'))
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(recorders).toHaveLength(2)
      // A nunca chegou em convertRecording (falhou antes, em arrayBuffer);
      // B chegou — só 1 chamada no total.
      expect(window.electronAPI.convertRecording).toHaveBeenCalledTimes(1)
    } finally {
      Blob.prototype.arrayBuffer = originalArrayBuffer
    }
  })

  // Regressão: sem o heartbeat, a rede de segurança de timeout fixo do
  // main.js forçaria o fechamento da janela com o cleanup ainda em
  // andamento (ex: dialog de salvar a gravação aberto), perdendo a
  // gravação em silêncio.
  it('cleanup via X da janela manda reportCleanupProgress (heartbeat pro main process)', async () => {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', mode: 'shadow', dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    const cleanupCb = window.electronAPI.onCleanupAndClose.mock.calls[0][0]

    await act(async () => { await cleanupCb() })

    expect(window.electronAPI.reportCleanupProgress).toHaveBeenCalled()
  })
})

describe('webcam — encerrar o programa que segura a câmera', () => {
  function mostrarWebcam(mode = 'normal') {
    render(<LiveSessionWindow />)
    fireLiveSessionInit({ sessionId: 's1', machineId: 'm1', machineName: 'PC-CAIXA-02', mode, dashboardToken: 'tok', serverUrl: 'https://s.example.com' })
    act(() => { lastUseLiveSessionArgs.onStatusChange('connected') })
    fireEvent.click(screen.getByText('📷 Ver webcam'))
  }
  function fireWebcamStatus(msg) {
    act(() => { lastUseLiveSessionArgs.onWebcamStatus(msg) })
  }

  it('mostra o holder e encerra pelo botão (com confirmação)', () => {
    mostrarWebcam()
    fireWebcamStatus({ type: 'webcam-status', state: 'in-use', holder: 'Zoom.exe', holderPid: '4321' })
    expect(screen.getByText(/sendo usada por: Zoom\.exe/)).toBeInTheDocument()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    fireEvent.click(screen.getByRole('button', { name: /Encerrar Zoom\.exe e tentar de novo/ }))
    expect(confirmSpy).toHaveBeenCalled()
    expect(sendWebcamKillHolderMock).toHaveBeenCalledTimes(1)
    confirmSpy.mockRestore()
  })

  it('cancelar na confirmação não encerra nada', () => {
    mostrarWebcam()
    fireWebcamStatus({ type: 'webcam-status', state: 'in-use', holder: 'Zoom.exe', holderPid: '4321' })
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    fireEvent.click(screen.getByRole('button', { name: /Encerrar Zoom\.exe/ }))
    expect(sendWebcamKillHolderMock).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it('sem holderPid (processo não rastreável): mostra o aviso sem botão de encerrar', () => {
    mostrarWebcam()
    fireWebcamStatus({ type: 'webcam-status', state: 'in-use', holder: 'Microsoft.WindowsCamera', holderPid: null })
    expect(screen.getByText(/sendo usada por: Microsoft\.WindowsCamera/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Encerrar/ })).toBeNull()
  })

  it('em Shadow não oferece encerrar (só observação)', () => {
    mostrarWebcam('shadow')
    fireWebcamStatus({ type: 'webcam-status', state: 'in-use', holder: 'Zoom.exe', holderPid: '4321' })
    expect(screen.getByText(/sendo usada por: Zoom\.exe/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Encerrar/ })).toBeNull()
  })
})
