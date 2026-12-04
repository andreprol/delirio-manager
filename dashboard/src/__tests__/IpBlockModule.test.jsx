import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { IpBlockModule } from '../components/IpBlockModule'

const STORES = [
  { key: 'escritorio_central', name: 'Escritório Central' },
  { key: 'tijuca',             name: 'Tijuca' },
]

vi.mock('../api', () => ({
  api: {
    ipBlock: {
      getStores: vi.fn(),
      list:      vi.fn(),
      search:    vi.fn(),
      block:     vi.fn(),
      unblock:   vi.fn(),
    },
  },
}))

import { api } from '../api'

beforeEach(() => {
  vi.clearAllMocks()
  api.ipBlock.getStores.mockResolvedValue(STORES)
  api.ipBlock.list.mockResolvedValue([])
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})

describe('IpBlockModule', () => {
  it('carrega lojas e lista vazia', async () => {
    render(<IpBlockModule onClose={() => {}} />)
    expect(await screen.findByText('Escritório Central')).toBeInTheDocument()
    expect(screen.getByText('Tijuca')).toBeInTheDocument()
  })

  it('busca por IP mostra em quais lojas está bloqueado', async () => {
    api.ipBlock.search.mockResolvedValue([
      { store_key: 'escritorio_central', store_name: 'Escritório Central', blocked_at: '2026-12-04T10:00:00Z' },
    ])
    render(<IpBlockModule onClose={() => {}} />)
    await screen.findByText('Escritório Central')

    fireEvent.change(screen.getByPlaceholderText(/194\.165/), { target: { value: '194.165.16.166' } })
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }))

    await waitFor(() => expect(api.ipBlock.search).toHaveBeenCalledWith('194.165.16.166'))
    expect(await screen.findByText(/Escritório Central — bloqueado desde/)).toBeInTheDocument()
  })

  it('busca por IP sem resultado mostra "não bloqueado"', async () => {
    api.ipBlock.search.mockResolvedValue([])
    render(<IpBlockModule onClose={() => {}} />)
    await screen.findByText('Escritório Central')

    fireEvent.change(screen.getByPlaceholderText(/194\.165/), { target: { value: '8.8.8.8' } })
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }))

    expect(await screen.findByText(/Não bloqueado em nenhuma loja/)).toBeInTheDocument()
  })

  it('bloquear com nenhuma loja selecionada (modo "escolher") fica desabilitado', async () => {
    render(<IpBlockModule onClose={() => {}} />)
    await screen.findByText('Escritório Central')

    fireEvent.change(screen.getByPlaceholderText(/Um IP por linha/), { target: { value: '194.165.16.166' } })
    fireEvent.click(screen.getByLabelText('Escolher lojas'))

    expect(screen.getByRole('button', { name: /Bloquear/ })).toBeDisabled()
  })

  it('bloqueia em todas as lojas (padrão) e confirma antes', async () => {
    api.ipBlock.block.mockResolvedValue({ ok: true, results: [{ ip: '194.165.16.166', store: 'escritorio_central', ok: true }] })
    render(<IpBlockModule onClose={() => {}} />)
    await screen.findByText('Escritório Central')

    fireEvent.change(screen.getByPlaceholderText(/Um IP por linha/), { target: { value: '194.165.16.166' } })
    fireEvent.click(screen.getByRole('button', { name: /Bloquear/ }))

    await waitFor(() => expect(api.ipBlock.block).toHaveBeenCalledWith('194.165.16.166', 'all'))
    expect(window.confirm).toHaveBeenCalled()
  })

  it('múltiplos IPs separados por linha viram array na chamada', async () => {
    api.ipBlock.block.mockResolvedValue({ ok: true, results: [] })
    render(<IpBlockModule onClose={() => {}} />)
    await screen.findByText('Escritório Central')

    fireEvent.change(screen.getByPlaceholderText(/Um IP por linha/), { target: { value: '1.1.1.1\n2.2.2.2' } })
    fireEvent.click(screen.getByRole('button', { name: /Bloquear/ }))

    await waitFor(() => expect(api.ipBlock.block).toHaveBeenCalledWith(['1.1.1.1', '2.2.2.2'], 'all'))
  })

  it('mostra erro quando falha parcial (1 loja falhou) sem travar a tela', async () => {
    api.ipBlock.block.mockResolvedValue({
      ok: false,
      results: [
        { ip: '194.165.16.166', store: 'tijuca', storeName: 'Tijuca', ok: false, error: 'Timeout' },
        { ip: '194.165.16.166', store: 'escritorio_central', storeName: 'Escritório Central', ok: true },
      ],
    })
    render(<IpBlockModule onClose={() => {}} />)
    await screen.findByText('Escritório Central')

    fireEvent.change(screen.getByPlaceholderText(/Um IP por linha/), { target: { value: '194.165.16.166' } })
    fireEvent.click(screen.getByRole('button', { name: /Bloquear/ }))

    expect(await screen.findByText(/1 falha/)).toBeInTheDocument()
  })

  it('desbloquear pede confirmação e chama api.ipBlock.unblock', async () => {
    api.ipBlock.list.mockResolvedValue([
      { ip: '194.165.16.166', store_key: 'escritorio_central', store_name: 'Escritório Central', blocked_at: '2026-12-04T10:00:00Z' },
    ])
    api.ipBlock.unblock.mockResolvedValue({ ok: true, results: [{ store: 'escritorio_central', ok: true }] })
    render(<IpBlockModule onClose={() => {}} />)

    fireEvent.click(await screen.findByText('Escritório Central'))
    fireEvent.click(await screen.findByRole('button', { name: 'Desbloquear' }))

    await waitFor(() => expect(api.ipBlock.unblock).toHaveBeenCalledWith('194.165.16.166', ['escritorio_central']))
  })
})
