import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { InstallCommandsModal } from '../components/InstallCommandsModal'
import { api, getAdminSecret } from '../api'

vi.mock('../api', () => ({
  getAdminSecret: vi.fn(),
  api: { installCommands: { list: vi.fn(), save: vi.fn() } },
}))

const SAVED_AT = '2026-12-30T12:00:00Z'
const agentCmd = { key: 'agent',     command: 'comando-do-agente', updatedAt: SAVED_AT }
const emptyDm  = { key: 'dashboard', command: null,                updatedAt: null }

const writeText = vi.fn()
const agentBox  = () => within(screen.getByRole('region', { name: /Agente/ }))
const dmBox     = () => within(screen.getByRole('region', { name: /Delirio Manager/ }))
const click     = (el) => act(async () => { fireEvent.click(el) })

async function open(onClose = () => {}) {
  render(<InstallCommandsModal onClose={onClose} />)
  await screen.findByText('comando-do-agente')
}

beforeEach(() => {
  vi.clearAllMocks()
  getAdminSecret.mockReturnValue('segredo-de-teste')
  api.installCommands.list.mockResolvedValue([agentCmd, emptyDm])
  writeText.mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
})
afterEach(() => vi.unstubAllGlobals())

describe('InstallCommandsModal', () => {
  it('sem admin secret neste PC, explica o que falta e nem consulta o servidor', () => {
    getAdminSecret.mockReturnValue('')
    render(<InstallCommandsModal onClose={() => {}} />)
    expect(screen.getByText(/configure o admin secret/)).toBeInTheDocument()
    expect(api.installCommands.list).not.toHaveBeenCalled()
  })

  it('servidor recusa ou está fora do ar: mostra o motivo', async () => {
    api.installCommands.list.mockRejectedValue(new Error('X-Admin-Secret inválido'))
    render(<InstallCommandsModal onClose={() => {}} />)
    expect(await screen.findByText(/X-Admin-Secret inválido/)).toBeInTheDocument()
    expect(screen.queryByText('Carregando...')).not.toBeInTheDocument()
  })

  it('Copiar manda exatamente o comando salvo e avisa', async () => {
    await open()
    await click(agentBox().getByText('Copiar'))
    expect(writeText).toHaveBeenCalledWith('comando-do-agente')
    expect(agentBox().getByText('✓ Copiado')).toBeInTheDocument()
  })

  it('falha ao copiar não finge sucesso', async () => {
    writeText.mockRejectedValue(new Error('negado'))
    await open()
    await click(agentBox().getByText('Copiar'))
    expect(agentBox().getByText(/Não consegui copiar/)).toBeInTheDocument()
    expect(agentBox().queryByText('✓ Copiado')).not.toBeInTheDocument()
  })

  it('comando não cadastrado não oferece Copiar', async () => {
    await open()
    expect(dmBox().getByText('Ainda não cadastrado.')).toBeInTheDocument()
    expect(dmBox().queryByText('Copiar')).not.toBeInTheDocument()
  })

  it('cadastrar salva o texto sem espaços nas pontas e passa a mostrá-lo', async () => {
    api.installCommands.save.mockResolvedValue({ key: 'dashboard', command: 'comando-do-painel', updatedAt: SAVED_AT })
    await open()
    await click(dmBox().getByText('Cadastrar'))
    expect(dmBox().getByText('Salvar')).toBeDisabled()

    fireEvent.change(dmBox().getByRole('textbox'), { target: { value: '  comando-do-painel \n' } })
    await click(dmBox().getByText('Salvar'))

    expect(api.installCommands.save).toHaveBeenCalledWith('dashboard', 'comando-do-painel')
    expect(dmBox().getByText('comando-do-painel')).toBeInTheDocument()
    expect(agentBox().getByText('comando-do-agente')).toBeInTheDocument()
  })

  it('erro ao salvar mantém o texto digitado na tela', async () => {
    api.installCommands.save.mockRejectedValue(new Error('HTTP 500'))
    await open()
    await click(agentBox().getByText('Editar'))
    fireEvent.change(agentBox().getByRole('textbox'), { target: { value: 'novo' } })
    await click(agentBox().getByText('Salvar'))
    expect(agentBox().getByText(/Não salvou: HTTP 500/)).toBeInTheDocument()
    expect(agentBox().getByRole('textbox')).toHaveValue('novo')
  })

  it('Cancelar descarta a edição', async () => {
    await open()
    await click(agentBox().getByText('Editar'))
    fireEvent.change(agentBox().getByRole('textbox'), { target: { value: 'outro' } })
    await click(agentBox().getByText('Cancelar'))
    expect(agentBox().getByText('comando-do-agente')).toBeInTheDocument()
    expect(api.installCommands.save).not.toHaveBeenCalled()
  })

  it('Fechar chama onClose', async () => {
    const onClose = vi.fn()
    await open(onClose)
    await click(screen.getByText('Fechar'))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })
})
