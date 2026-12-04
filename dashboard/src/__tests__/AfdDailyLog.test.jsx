import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../api', () => ({
  api: {
    rh: {
      getAfdDailyLog: vi.fn(),
      runAfdDaily:    vi.fn(),
    },
  },
}))

import { api } from '../api'
import { AfdDailyLog } from '../components/RhModule'

beforeEach(() => {
  vi.clearAllMocks()
})

const LOG_02_12 = {
  date: '2026-12-02',
  startedAt: '2026-12-03T02:00:00.000Z',
  finishedAt: '2026-12-03T02:04:00.000Z',
  items: [
    { ip: '192.168.15.151', store: 'Gávea',      status: 'done',   filePath: 'Z:\\AFDs\\Diario_2026\\2026-12-02\\Ponto_Gavea_03-12-2026_02-00-10.txt' },
    { ip: '192.168.14.151', store: 'Metro',       status: 'failed', error: 'Relógio offline: timeout' },
    { ip: '192.168.12.151', store: 'Bshop',       status: 'empty',  error: 'Relógio devolveu resposta sem dados reconhecíveis pra esse dia (pode ser que não tenha havido eventos).' },
    { ip: '192.168.10.150', store: 'Niterói',     status: 'skipped', error: 'Fora da automação diária (relógio inacessível ou excluído manualmente).' },
  ],
}

describe('AfdDailyLog — estado inicial', () => {
  it('sem datas disponíveis → mensagem de nenhuma leitura diária rodou ainda', async () => {
    api.rh.getAfdDailyLog.mockResolvedValue({ dates: [] })
    render(<AfdDailyLog />)
    await waitFor(() => expect(screen.getByText(/nenhuma leitura diária rodou ainda/i)).toBeInTheDocument())
  })

  it('com datas disponíveis → seleciona a mais recente e mostra a tabela', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-12-02', '2026-12-01'] })
      return Promise.resolve(LOG_02_12)
    })
    render(<AfdDailyLog />)

    await waitFor(() => expect(screen.getByText('Gávea')).toBeInTheDocument())
    expect(screen.getByText('Metro')).toBeInTheDocument()
    expect(screen.getByText('Bshop')).toBeInTheDocument()
    expect(screen.getByText('Niterói')).toBeInTheDocument()
    expect(screen.getByText('⏭️ Fora da automação')).toBeInTheDocument()
  })
})

describe('AfdDailyLog — o que faltou', () => {
  it('loja com failed/empty → banner de aviso lista as lojas que faltaram', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-12-02'] })
      return Promise.resolve(LOG_02_12)
    })
    render(<AfdDailyLog />)

    await waitFor(() => expect(screen.getByText(/faltou leitura em 2 loja/i)).toBeInTheDocument())
    expect(screen.getByText(/metro, bshop/i)).toBeInTheDocument()
  })

  it('skipped (Niterói) não entra na contagem de "faltou leitura" — é esperado, não um erro', async () => {
    const LOG_SEM_FALHA = {
      ...LOG_02_12,
      items: [
        { ip: '192.168.15.151', store: 'Gávea',  status: 'done', filePath: 'x.txt' },
        { ip: '192.168.10.150', store: 'Niterói', status: 'skipped', error: 'Fora da automação diária.' },
      ],
    }
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-12-02'] })
      return Promise.resolve(LOG_SEM_FALHA)
    })
    render(<AfdDailyLog />)

    await waitFor(() => expect(screen.getByText('Gávea')).toBeInTheDocument())
    expect(screen.queryByText(/faltou leitura/i)).not.toBeInTheDocument()
  })

  it('dia sem leitura registrada (404) → mensagem específica, não banner de erro genérico', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-11-15'] })
      return Promise.reject(new Error('Nenhuma leitura diária registrada pra esse dia.'))
    })
    render(<AfdDailyLog />)

    await waitFor(() => expect(screen.getByText(/nenhuma leitura registrada pra esse dia ainda/i)).toBeInTheDocument())
  })
})

describe('AfdDailyLog — disparo manual', () => {
  it('clicar em "Rodar leitura desse dia" chama runAfdDaily e troca pra data retornada', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: [] })
      return Promise.resolve(LOG_02_12)
    })
    api.rh.runAfdDaily.mockResolvedValue({ status: 'running', date: '2026-12-01' })

    render(<AfdDailyLog />)
    await waitFor(() => expect(screen.getByRole('button', { name: /rodar leitura desse dia/i })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: /rodar leitura desse dia/i }))

    await waitFor(() => expect(api.rh.runAfdDaily).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText('Gávea')).toBeInTheDocument())
  })

  it('falha ao disparar → exibe banner de erro', async () => {
    api.rh.getAfdDailyLog.mockResolvedValue({ dates: [] })
    api.rh.runAfdDaily.mockRejectedValue(new Error('Já existe uma leitura diária em andamento (2026-12-01)'))

    render(<AfdDailyLog />)
    await waitFor(() => expect(screen.getByRole('button', { name: /rodar leitura desse dia/i })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /rodar leitura desse dia/i }))

    await waitFor(() => expect(screen.getByText(/já existe uma leitura diária em andamento/i)).toBeInTheDocument())
  })
})

describe('AfdDailyLog — forçar releitura de loja(s) específica(s)', () => {
  it('marcar o checkbox de uma loja e clicar em "Rodar 1 loja selecionada" chama runAfdDaily com date+ips', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-12-02'] })
      return Promise.resolve(LOG_02_12)
    })
    api.rh.runAfdDaily.mockResolvedValue({ status: 'running', date: '2026-12-02', ips: ['192.168.14.151'] })

    render(<AfdDailyLog />)
    await waitFor(() => expect(screen.getByText('Metro')).toBeInTheDocument())

    fireEvent.click(screen.getByLabelText('Selecionar Metro'))
    fireEvent.click(screen.getByRole('button', { name: /rodar 1 loja selecionada/i }))

    await waitFor(() => expect(api.rh.runAfdDaily).toHaveBeenCalledWith('2026-12-02', ['192.168.14.151']))
  })

  it('"Selecionar faltantes" marca só failed/empty/not_run, não as done/skipped', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-12-02'] })
      return Promise.resolve(LOG_02_12)
    })

    render(<AfdDailyLog />)
    await waitFor(() => expect(screen.getByText(/selecionar faltantes/i)).toBeInTheDocument())

    fireEvent.click(screen.getByText(/selecionar faltantes/i))

    expect(screen.getByRole('button', { name: /rodar 2 lojas selecionadas/i })).toBeInTheDocument()
    expect(screen.getByLabelText('Selecionar Metro')).toBeChecked()
    expect(screen.getByLabelText('Selecionar Bshop')).toBeChecked()
    expect(screen.getByLabelText('Selecionar Gávea')).not.toBeChecked()
    expect(screen.getByLabelText('Selecionar Niterói')).not.toBeChecked()
  })

  it('"Limpar seleção" desmarca tudo e esconde o botão de rodar selecionadas', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-12-02'] })
      return Promise.resolve(LOG_02_12)
    })

    render(<AfdDailyLog />)
    await waitFor(() => expect(screen.getByText(/selecionar faltantes/i)).toBeInTheDocument())
    fireEvent.click(screen.getByText(/selecionar faltantes/i))
    fireEvent.click(screen.getByText(/limpar seleção/i))

    expect(screen.queryByRole('button', { name: /rodar.*selecionada/i })).not.toBeInTheDocument()
  })

  it('trocar o dia selecionado zera a seleção anterior', async () => {
    api.rh.getAfdDailyLog.mockImplementation((date) => {
      if (!date) return Promise.resolve({ dates: ['2026-12-02', '2026-12-01'] })
      return Promise.resolve(LOG_02_12)
    })

    render(<AfdDailyLog />)
    await waitFor(() => expect(screen.getByText(/selecionar faltantes/i)).toBeInTheDocument())
    fireEvent.click(screen.getByText(/selecionar faltantes/i))
    expect(screen.getByRole('button', { name: /rodar.*selecionada/i })).toBeInTheDocument()

    fireEvent.change(screen.getByDisplayValue('2026-12-02'), { target: { value: '2026-12-01' } })

    await waitFor(() => expect(screen.queryByRole('button', { name: /rodar.*selecionada/i })).not.toBeInTheDocument())
  })
})
