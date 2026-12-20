import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../api', () => ({
  api: {
    rh: {
      getClockStatus: vi.fn(),
      markClockNew:   vi.fn(),
      refreshClocks:  vi.fn(),
      getEmployees:   vi.fn(),
      rebootClock:    vi.fn(),
    },
  },
  getAdminSecret: vi.fn(),
}))

import { api, getAdminSecret } from '../api'
import { ClockStatusGrid } from '../components/ClockStatusGrid'

const SAMPLE_STATUS = {
  total: 9,
  reachable: 9,
  timestamp: '2026-09-10T12:00:00.000Z',
  armed: [],
  clocks: [
    { ip: '192.168.14.151', reachable: true, responseTimeMs: 40 },
    { ip: '192.168.15.151', reachable: true, responseTimeMs: 55 },
    { ip: '192.168.12.151', reachable: true, responseTimeMs: 30 },
    { ip: '192.168.0.151',  reachable: true, responseTimeMs: 20 },
    { ip: '192.168.13.151', reachable: true, responseTimeMs: 25 },
    { ip: '192.168.18.151', reachable: true, responseTimeMs: 35 },
    { ip: '192.168.16.151', reachable: true, responseTimeMs: 45 },
    { ip: '192.168.20.151', reachable: true, responseTimeMs: 50 },
    { ip: '192.168.10.150', reachable: true, responseTimeMs: 60 },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
  api.rh.getClockStatus.mockResolvedValue(SAMPLE_STATUS)
  getAdminSecret.mockReturnValue('segredo-admin')
})

// window.confirm via vi.spyOn: restaurado depois de cada teste (nao vaza pra outros arquivos).
afterEach(() => {
  vi.restoreAllMocks()
})

describe('ClockStatusGrid — botão "Marcar como relógio novo"', () => {
  it('exibe o botão em cada card de relógio após carregar', async () => {
    render(<ClockStatusGrid />)
    await waitFor(() => expect(screen.getAllByText(/marcar como relógio novo/i)).toHaveLength(9))
  })

  it('pede confirmação e chama api.rh.markClockNew com o IP correto', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.rh.markClockNew.mockResolvedValue({ ok: true, ip: '192.168.14.151' })

    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/marcar como relógio novo/i))

    fireEvent.click(screen.getAllByText(/marcar como relógio novo/i)[0])

    expect(window.confirm).toHaveBeenCalled()
    await waitFor(() => expect(api.rh.markClockNew).toHaveBeenCalledWith('192.168.14.151'))
  })

  it('não chama a API se o usuário cancelar a confirmação', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)

    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/marcar como relógio novo/i))

    fireEvent.click(screen.getAllByText(/marcar como relógio novo/i)[0])

    expect(window.confirm).toHaveBeenCalled()
    expect(api.rh.markClockNew).not.toHaveBeenCalled()
  })

  it('troca o botão por um badge "aguardando releitura" após marcar com sucesso', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.rh.markClockNew.mockResolvedValue({ ok: true, ip: '192.168.14.151' })

    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/marcar como relógio novo/i))

    fireEvent.click(screen.getAllByText(/marcar como relógio novo/i)[0])

    await waitFor(() => expect(screen.getByText(/aguardando releitura/i)).toBeInTheDocument())
    expect(screen.getAllByText(/marcar como relógio novo/i)).toHaveLength(8)
  })

  it('mostra erro se a chamada de marcar falhar, sem trocar pelo badge', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.rh.markClockNew.mockRejectedValue(new Error('clock-proxy indisponível'))

    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/marcar como relógio novo/i))

    fireEvent.click(screen.getAllByText(/marcar como relógio novo/i)[0])

    await waitFor(() => expect(screen.getByText(/clock-proxy indisponível/i)).toBeInTheDocument())
    expect(screen.queryByText(/aguardando releitura/i)).not.toBeInTheDocument()
  })

  it('não exibe o botão em cards placeholder (IP sem dado real retornado pela API)', async () => {
    api.rh.getClockStatus.mockResolvedValue({
      total: 9,
      reachable: 2,
      timestamp: '2026-09-10T12:00:00.000Z',
      armed: [],
      clocks: [
        { ip: '192.168.14.151', reachable: true, responseTimeMs: 40 },
        { ip: '192.168.15.151', reachable: true, responseTimeMs: 55 },
      ],
    })

    render(<ClockStatusGrid />)

    await waitFor(() => expect(screen.getAllByText(/marcar como relógio novo/i)).toHaveLength(2))
    expect(screen.getAllByText(/aguardando o relógio responder/i)).toHaveLength(7)
  })

  it('exibe o badge "aguardando releitura" já no carregamento inicial se o servidor reportar a flag armada', async () => {
    api.rh.getClockStatus.mockResolvedValue({
      ...SAMPLE_STATUS,
      armed: ['192.168.14.151'],
    })

    render(<ClockStatusGrid />)

    await waitFor(() => expect(screen.getByText(/aguardando releitura/i)).toBeInTheDocument())
    expect(api.rh.markClockNew).not.toHaveBeenCalled()
    expect(screen.getAllByText(/marcar como relógio novo/i)).toHaveLength(8)
  })

  it('desabilita o botão e mostra "Marcando…" enquanto a chamada está em voo', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let resolvePromise
    api.rh.markClockNew.mockImplementation(() => new Promise(r => { resolvePromise = r }))

    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/marcar como relógio novo/i))

    fireEvent.click(screen.getAllByText(/marcar como relógio novo/i)[0])

    await waitFor(() => expect(screen.getByText(/marcando/i)).toBeInTheDocument())
    expect(screen.getByText(/marcando/i)).toBeDisabled()

    resolvePromise({ ok: true, ip: '192.168.14.151' })
    await waitFor(() => expect(screen.getByText(/aguardando releitura/i)).toBeInTheDocument())
  })
})

describe('ClockStatusGrid — botão "Forçar releitura de funcionários"', () => {
  it('exibe o botão em cada card reachable', async () => {
    render(<ClockStatusGrid />)
    await waitFor(() => expect(screen.getAllByText(/forçar releitura/i)).toHaveLength(9))
  })

  it('não exibe o botão em cards placeholder', async () => {
    api.rh.getClockStatus.mockResolvedValue({
      total: 9,
      reachable: 2,
      timestamp: '2026-09-10T12:00:00.000Z',
      armed: [],
      clocks: [
        { ip: '192.168.14.151', reachable: true, responseTimeMs: 40 },
        { ip: '192.168.15.151', reachable: true, responseTimeMs: 55 },
      ],
    })

    render(<ClockStatusGrid />)

    await waitFor(() => expect(screen.getAllByText(/forçar releitura/i)).toHaveLength(2))
  })

  it('chama refreshClocks com o IP correto e depois confirma via polling de getEmployees', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    api.rh.refreshClocks.mockResolvedValue({ status: 'started', clockIps: ['192.168.14.151'] })
    api.rh.getEmployees.mockResolvedValue({ total: 10 })

    render(<ClockStatusGrid />)
    await vi.waitFor(() => screen.getAllByText(/forçar releitura/i))

    fireEvent.click(screen.getAllByText(/forçar releitura/i)[0])

    await vi.waitFor(() => expect(api.rh.refreshClocks).toHaveBeenCalledWith(['192.168.14.151']))

    await vi.advanceTimersByTimeAsync(5000)

    await vi.waitFor(() => expect(screen.getByText(/releitura concluída/i)).toBeInTheDocument())
    vi.useRealTimers()
  })

  it('mostra erro se refreshClocks falhar', async () => {
    api.rh.refreshClocks.mockRejectedValue(new Error('clock-proxy indisponível'))

    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/forçar releitura/i))

    fireEvent.click(screen.getAllByText(/forçar releitura/i)[0])

    await waitFor(() => expect(screen.getByText(/clock-proxy indisponível/i)).toBeInTheDocument())
  })

  it('mostra "ainda processando" se getEmployees continuar _pending após esgotar as tentativas', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    api.rh.refreshClocks.mockResolvedValue({ status: 'started', clockIps: ['192.168.14.151'] })
    api.rh.getEmployees.mockResolvedValue({ _pending: true, status: 'running' })

    render(<ClockStatusGrid />)
    await vi.waitFor(() => screen.getAllByText(/forçar releitura/i))

    fireEvent.click(screen.getAllByText(/forçar releitura/i)[0])
    await vi.waitFor(() => expect(api.rh.refreshClocks).toHaveBeenCalledWith(['192.168.14.151']))

    await vi.advanceTimersByTimeAsync(30 * 5000)

    await vi.waitFor(() => expect(screen.getByText(/ainda processando/i)).toBeInTheDocument())
    vi.useRealTimers()
  }, 15000)

  it('desabilita "forçar releitura" nos outros cards enquanto um refresh está em andamento', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let resolveRefresh
    api.rh.refreshClocks.mockImplementation(() => new Promise(r => { resolveRefresh = r }))

    render(<ClockStatusGrid />)
    await vi.waitFor(() => screen.getAllByText(/forçar releitura/i))

    const buttons = screen.getAllByText(/forçar releitura/i)
    fireEvent.click(buttons[0])

    await vi.waitFor(() => expect(screen.getAllByText(/forçar releitura/i)[1]).toBeDisabled())

    resolveRefresh({ status: 'started' })
    vi.useRealTimers()
  })
})

describe('ClockStatusGrid — botão "Reiniciar relógio"', () => {
  const withReboot = {
    ...SAMPLE_STATUS,
    clocks: SAMPLE_STATUS.clocks.map((c, i) => ({ ...c, rebootAvailable: i === 0 })),
  }

  it('sem rebootAvailable: nenhum botão ativo, só o desabilitado do Metropolitano', async () => {
    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/marcar como relógio novo/i))
    expect(screen.queryByText('⏻ Reiniciar relógio')).toBeNull()
    const previews = screen.getAllByText(/aguardando shelly/i)
    expect(previews).toHaveLength(1)
    expect(previews[0]).toBeDisabled()
    fireEvent.click(previews[0])
    expect(api.rh.rebootClock).not.toHaveBeenCalled()
  })

  it('Metropolitano com rebootAvailable: botão ativo no lugar do desabilitado', async () => {
    api.rh.getClockStatus.mockResolvedValue(withReboot)
    render(<ClockStatusGrid />)
    await waitFor(() => expect(screen.getByText('⏻ Reiniciar relógio')).not.toBeDisabled())
    expect(screen.queryByText(/aguardando shelly/i)).toBeNull()
  })

  it('não exibe o botão sem X-Admin-Secret configurado, mesmo com rebootAvailable', async () => {
    getAdminSecret.mockReturnValue('')
    api.rh.getClockStatus.mockResolvedValue(withReboot)
    render(<ClockStatusGrid />)
    await waitFor(() => screen.getAllByText(/marcar como relógio novo/i))
    expect(screen.queryByText(/reiniciar relógio/i)).toBeNull()
  })

  it('exibe o botão só nos relógios com rebootAvailable', async () => {
    api.rh.getClockStatus.mockResolvedValue(withReboot)
    render(<ClockStatusGrid />)
    await waitFor(() => expect(screen.getAllByText(/reiniciar relógio/i)).toHaveLength(1))
  })

  it('não chama a API se o usuário cancelar', async () => {
    api.rh.getClockStatus.mockResolvedValue(withReboot)
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    render(<ClockStatusGrid />)
    fireEvent.click(await screen.findByText(/reiniciar relógio/i))
    expect(window.confirm).toHaveBeenCalled()
    expect(api.rh.rebootClock).not.toHaveBeenCalled()
  })

  it('confirmando, chama rebootClock com o IP e mostra mensagem de sucesso', async () => {
    api.rh.getClockStatus.mockResolvedValue(withReboot)
    api.rh.rebootClock.mockResolvedValue({ ok: true })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ClockStatusGrid />)
    fireEvent.click(await screen.findByText(/reiniciar relógio/i))
    await waitFor(() => expect(api.rh.rebootClock).toHaveBeenCalledWith('192.168.14.151'))
    expect(await screen.findByText(/energia cortada às \d{2}:\d{2}/i)).toBeTruthy()
  })

  it('mostra a mensagem de erro quando o reinício falha', async () => {
    api.rh.getClockStatus.mockResolvedValue(withReboot)
    api.rh.rebootClock.mockRejectedValue(new Error('Aguarde 4 min para reiniciar de novo'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ClockStatusGrid />)
    fireEvent.click(await screen.findByText(/reiniciar relógio/i))
    expect(await screen.findByText(/aguarde 4 min/i)).toBeTruthy()
  })

  it('recarrega o status 90 s depois do sucesso', async () => {
    api.rh.getClockStatus.mockResolvedValue(withReboot)
    api.rh.rebootClock.mockResolvedValue({ ok: true })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ClockStatusGrid />)
    const btn = await screen.findByText(/reiniciar relógio/i)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      fireEvent.click(btn)
      await screen.findByText(/energia cortada/i)
      expect(api.rh.getClockStatus).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(90000)
      expect(api.rh.getClockStatus).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
