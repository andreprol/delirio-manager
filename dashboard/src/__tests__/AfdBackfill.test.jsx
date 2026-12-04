import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../api', () => ({
  api: {
    rh: {
      startAfdBackfill:     vi.fn(),
      getAfdBackfillStatus: vi.fn(),
      resetAfdBackfill:     vi.fn(),
    },
  },
}))

import { api } from '../api'
import { AfdBackfill } from '../components/RhModule'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('AfdBackfill — estado inicial', () => {
  it('sem job anterior → mensagem de nenhuma extração rodada', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue({ status: 'none' })
    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByText(/nenhuma extração retroativa rodada ainda/i)).toBeInTheDocument())
  })

  it('erro ao consultar status → exibe banner de erro', async () => {
    api.rh.getAfdBackfillStatus.mockRejectedValue(new Error('Falha ao conectar com o clock-proxy'))
    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByText(/falha ao conectar com o clock-proxy/i)).toBeInTheDocument())
  })
})

describe('AfdBackfill — iniciar extração', () => {
  it('clicar em "Iniciar extração retroativa" chama startAfdBackfill com os 6 meses jun–nov/2026', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue({ status: 'none' })
    api.rh.startAfdBackfill.mockResolvedValue({ jobId: 'afd-backfill-1', status: 'running', total: 54 })

    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByRole('button', { name: /iniciar extração retroativa/i })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: /iniciar extração retroativa/i }))

    await waitFor(() => expect(api.rh.startAfdBackfill).toHaveBeenCalledWith([
      { year: 2026, month: 6 },
      { year: 2026, month: 7 },
      { year: 2026, month: 8 },
      { year: 2026, month: 9 },
      { year: 2026, month: 10 },
      { year: 2026, month: 11 },
    ]))
  })

  it('falha ao iniciar → exibe banner de erro e não trava o botão desabilitado', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue({ status: 'none' })
    api.rh.startAfdBackfill.mockRejectedValue(new Error('Já existe um backfill em andamento'))

    render(<AfdBackfill />)
    await waitFor(() => screen.getByRole('button', { name: /iniciar extração retroativa/i }))
    fireEvent.click(screen.getByRole('button', { name: /iniciar extração retroativa/i }))

    await waitFor(() => expect(screen.getByText(/já existe um backfill em andamento/i)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /iniciar extração retroativa/i })).toBeEnabled()
  })
})

describe('AfdBackfill — tabela de progresso', () => {
  const JOB_EM_ANDAMENTO = {
    status: 'running',
    startedAt: '2026-12-02T14:40:00.000Z',
    items: [
      { ip: '192.168.14.151', store: 'Metro',    year: 2026, month: 6, status: 'empty', error: 'Relógio devolveu resposta sem dados reconhecíveis pra esse período (pode ser que esse mês não tenha eventos nesse relógio).', filePath: 'Z:\\AFDs\\Retroativo_2026\\2026-06\\Ponto_Metro_02-12-2026_14-45-00.txt' },
      { ip: '192.168.18.151', store: 'Ipanema',  year: 2026, month: 6, status: 'done',  filePath: 'Z:\\AFDs\\Retroativo_2026\\2026-06\\Ponto_Ipanema_02-12-2026_14-46-00.txt' },
      { ip: '192.168.20.151', store: 'Tijuca',   year: 2026, month: 6, status: 'failed', error: 'Erro Playwright: Timeout — tela: "Comunicando com equipamento"' },
      { ip: '192.168.0.151',  store: 'Assembleia', year: 2026, month: 7, status: 'running' },
      { ip: '192.168.12.151', store: 'Bshop',    year: 2026, month: 7, status: 'pending' },
    ],
  }

  it('mostra o rótulo e o detalhe corretos pra cada status (done/empty/failed/running/pending)', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue(JOB_EM_ANDAMENTO)
    render(<AfdBackfill />)

    await waitFor(() => expect(screen.getByText('✅ Concluído')).toBeInTheDocument())
    expect(screen.getByText('⚠️ Sem dados')).toBeInTheDocument()
    expect(screen.getByText('❌ Falhou')).toBeInTheDocument()
    expect(screen.getByText('🔄 Extraindo…')).toBeInTheDocument()
    expect(screen.getByText('⏳ Aguardando')).toBeInTheDocument()

    // 'empty' mostra o motivo, não o nome do arquivo (evita parecer sucesso silencioso)
    expect(screen.getByText(/sem dados reconhecíveis pra esse período/i)).toBeInTheDocument()
    // 'done' mostra o nome do arquivo final
    expect(screen.getByText('Ponto_Ipanema_02-12-2026_14-46-00.txt')).toBeInTheDocument()
    // 'failed' mostra o erro
    expect(screen.getByText(/erro playwright: timeout/i)).toBeInTheDocument()
  })

  it('resumo mostra contagem de concluídos e com erro', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue(JOB_EM_ANDAMENTO)
    render(<AfdBackfill />)
    // 1 done (empty não conta como concluído) de 5 itens, 2 com erro (failed; empty não é contado como erro aqui)
    await waitFor(() => expect(screen.getByText(/1\/5 concluído/i)).toBeInTheDocument())
    expect(screen.getByText(/1 com erro/i)).toBeInTheDocument()
  })

  it('backfill em andamento → botão de iniciar fica desabilitado', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue(JOB_EM_ANDAMENTO)
    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByRole('button', { name: /em andamento/i })).toBeDisabled())
  })

  it('backfill em andamento → botão de resetar nem aparece (evita resetar durante a extração)', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue(JOB_EM_ANDAMENTO)
    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByRole('button', { name: /em andamento/i })).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /resetar histórico/i })).not.toBeInTheDocument()
  })
})

describe('AfdBackfill — resetar histórico', () => {
  const JOB_CONCLUIDO = {
    status: 'done',
    startedAt: '2026-11-20T10:00:00.000Z',
    items: [
      { ip: '192.168.14.151', store: 'Metro', year: 2026, month: 6, status: 'done', filePath: 'Z:\\x\\Ponto_Metro.txt' },
    ],
  }

  it('sem job anterior → botão de resetar nem aparece', async () => {
    api.rh.getAfdBackfillStatus.mockResolvedValue({ status: 'none' })
    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByText(/nenhuma extração retroativa rodada ainda/i)).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /resetar histórico/i })).not.toBeInTheDocument()
  })

  it('confirma e clica em "Resetar histórico" → chama resetAfdBackfill e reconsulta o status', async () => {
    window.confirm = vi.fn(() => true)
    api.rh.getAfdBackfillStatus.mockResolvedValue(JOB_CONCLUIDO)
    api.rh.resetAfdBackfill.mockResolvedValue({ ok: true })

    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByRole('button', { name: /resetar histórico/i })).toBeInTheDocument())

    // Só muda a resposta da próxima consulta depois que o estado "concluído"
    // já renderizou — senão o 2º valor é consumido cedo demais (o efeito
    // re-pollа sempre que job?.status muda, não só a cada 4s).
    api.rh.getAfdBackfillStatus.mockResolvedValue({ status: 'none' })
    fireEvent.click(screen.getByRole('button', { name: /resetar histórico/i }))

    expect(window.confirm).toHaveBeenCalled()
    await waitFor(() => expect(api.rh.resetAfdBackfill).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText(/nenhuma extração retroativa rodada ainda/i)).toBeInTheDocument())
  })

  it('cancela a confirmação → não chama resetAfdBackfill', async () => {
    window.confirm = vi.fn(() => false)
    api.rh.getAfdBackfillStatus.mockResolvedValue(JOB_CONCLUIDO)

    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByRole('button', { name: /resetar histórico/i })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /resetar histórico/i }))

    expect(window.confirm).toHaveBeenCalled()
    expect(api.rh.resetAfdBackfill).not.toHaveBeenCalled()
  })

  it('reset falha → exibe banner de erro', async () => {
    window.confirm = vi.fn(() => true)
    api.rh.getAfdBackfillStatus.mockResolvedValue(JOB_CONCLUIDO)
    api.rh.resetAfdBackfill.mockRejectedValue(new Error('Não dá pra resetar com um backfill em andamento.'))

    render(<AfdBackfill />)
    await waitFor(() => expect(screen.getByRole('button', { name: /resetar histórico/i })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /resetar histórico/i }))

    await waitFor(() => expect(screen.getByText(/não dá pra resetar com um backfill em andamento/i)).toBeInTheDocument())
  })
})
