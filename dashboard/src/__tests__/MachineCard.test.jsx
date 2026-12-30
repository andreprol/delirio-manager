import { render, screen, fireEvent, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MachineCard } from '../components/MachineCard'

// Mocks dos sub-componentes que fazem chamadas de rede
vi.mock('../components/EventsTab', () => ({
  EventsTab: () => <div data-testid="events-tab">EventsTab</div>,
}))
vi.mock('../components/InsightsTab', () => ({
  InsightsTab: () => <div data-testid="insights-tab">InsightsTab</div>,
}))
vi.mock('../api', () => ({
  api: {
    dr: { setup: vi.fn(), backupNow: vi.fn() },
    live: { start: vi.fn() },
  },
  getServerUrl: vi.fn(() => 'https://mock.example.com'),
}))

function makeMachine(overrides = {}) {
  return {
    id: 'mach-test',
    hostname: 'PC-BOH',
    displayName: null,
    status: 'online',
    location: 'Cidade',
    ipInterno: '192.168.1.10',
    mac: 'AA:BB:CC:DD:EE:FF',
    agentVersion: '1.5.18',
    lastSeen: new Date().toISOString(),
    onlineSince: null,
    lastMetrics: { cpuPct: 40, ramFreeMB: 4096, ramTotalMB: 8192, diskFreeGB: 50, diskTotalGB: 100, uptimeH: 5 },
    wolStatus: 'unknown',
    wolEverConfirmed: false,
    dr_setup: 'not_installed',
    critica: false,
    pendingCommand: false,
    winEventsUnread: 0,
    ...overrides,
  }
}

const noop = () => {}

beforeEach(() => {
  vi.clearAllMocks()
})

// ── Renderização básica ───────────────────────────────────────────────────────

describe('MachineCard — renderização básica', () => {
  it('exibe displayName quando disponível', () => {
    render(<MachineCard machine={makeMachine({ displayName: 'BOH Principal' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('BOH Principal')).toBeInTheDocument()
  })

  it('usa hostname como fallback quando displayName é null', () => {
    render(<MachineCard machine={makeMachine({ displayName: null })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('PC-BOH')).toBeInTheDocument()
  })

  it('exibe "Online" para status online', () => {
    render(<MachineCard machine={makeMachine({ status: 'online' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('Online')).toBeInTheDocument()
  })

  it('exibe "Offline" para status offline', () => {
    render(<MachineCard machine={makeMachine({ status: 'offline' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('Offline')).toBeInTheDocument()
  })

  it('exibe badge CRIT para máquina crítica', () => {
    render(<MachineCard machine={makeMachine({ critica: true })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('CRIT')).toBeInTheDocument()
  })

  it('não exibe badge CRIT para máquina não-crítica', () => {
    render(<MachineCard machine={makeMachine({ critica: false })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.queryByText('CRIT')).not.toBeInTheDocument()
  })

  it('exibe badge WoL ✓ para status wol_confirmed', () => {
    render(<MachineCard machine={makeMachine({ wolStatus: 'wol_confirmed' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('WoL ✓')).toBeInTheDocument()
  })

  it('exibe badge WoL ✗ para status driver_disabled', () => {
    render(<MachineCard machine={makeMachine({ wolStatus: 'driver_disabled' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('WoL ✗')).toBeInTheDocument()
  })

  it('não exibe badge WoL para status unknown', () => {
    render(<MachineCard machine={makeMachine({ wolStatus: 'unknown' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.queryByText(/WoL/)).not.toBeInTheDocument()
  })

  it('exibe badge DR ✓ para dr_setup configured', () => {
    render(<MachineCard machine={makeMachine({ dr_setup: 'configured' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.getByText('DR ✓')).toBeInTheDocument()
  })
})

// ── Expand / collapse ────────────────────────────────────────────────────────

describe('MachineCard — expand / collapse', () => {
  it('painel expandido está oculto inicialmente', () => {
    render(<MachineCard machine={makeMachine()}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.queryByText('Métricas')).not.toBeInTheDocument()
  })

  it('expande ao clicar no card', () => {
    const { container } = render(<MachineCard machine={makeMachine()}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    fireEvent.click(container.querySelector('.mc'))
    expect(screen.getByText('Métricas')).toBeInTheDocument()
  })

  it('colapsa ao clicar novamente', () => {
    const { container } = render(<MachineCard machine={makeMachine()}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    const card = container.querySelector('.mc')
    fireEvent.click(card)
    expect(screen.getByText('Métricas')).toBeInTheDocument()
    fireEvent.click(card)
    expect(screen.queryByText('Métricas')).not.toBeInTheDocument()
  })
})

// ── Botões de ação ────────────────────────────────────────────────────────────

describe('MachineCard — botões de ação (tab Métricas)', () => {
  function expandCard(container) {
    fireEvent.click(container.querySelector('.mc'))
  }

  it('botão Ligar desabilitado quando máquina online', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    expect(screen.getByRole('button', { name: 'Ligar' })).toBeDisabled()
  })

  it('botão Ligar habilitado quando máquina offline', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'offline' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    expect(screen.getByRole('button', { name: 'Ligar' })).not.toBeDisabled()
  })

  it('botões Reiniciar/Desligar desabilitados quando offline', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'offline' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    expect(screen.getByRole('button', { name: /reiniciar/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /desligar/i })).toBeDisabled()
  })

  it('botões Reiniciar/Desligar habilitados quando online', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    expect(screen.getByRole('button', { name: /reiniciar/i })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: /desligar/i })).not.toBeDisabled()
  })

  it('clique em Reiniciar chama onCommand(machineId, "reboot")', async () => {
    const onCommand = vi.fn().mockResolvedValue(undefined)
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online', critica: false })}
      onCommand={onCommand} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    fireEvent.click(screen.getByRole('button', { name: /reiniciar/i }))
    expect(onCommand).toHaveBeenCalledWith('mach-test', 'reboot', {}, undefined)
  })

  it('clique em Ligar chama onWol(machineId)', async () => {
    const onWol = vi.fn().mockResolvedValue(undefined)
    const { container } = render(<MachineCard machine={makeMachine({ status: 'offline' })}
      onCommand={noop} onWol={onWol} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    fireEvent.click(screen.getByRole('button', { name: 'Ligar' }))
    expect(onWol).toHaveBeenCalledWith('mach-test')
  })
})

// ── Caixa de confirmação — uninstall ─────────────────────────────────────────

describe('MachineCard — confirmação de uninstall', () => {
  function expandCard(container) {
    fireEvent.click(container.querySelector('.mc'))
  }

  it('abre caixa de confirmação ao clicar em Desinstalar', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online', displayName: 'BOH-01' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    fireEvent.click(screen.getByRole('button', { name: /desinstalar/i }))
    expect(screen.getByText(/permanentemente/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /confirmar/i })).toBeInTheDocument()
  })

  it('botão Confirmar desabilitado enquanto texto não bate com displayName', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online', displayName: 'BOH-01' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    fireEvent.click(screen.getByRole('button', { name: /desinstalar/i }))

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'texto-errado' } })
    expect(screen.getByRole('button', { name: /confirmar/i })).toBeDisabled()
  })

  it('botão Confirmar habilitado ao digitar displayName correto', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online', displayName: 'BOH-01' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    fireEvent.click(screen.getByRole('button', { name: /desinstalar/i }))

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'BOH-01' } })
    expect(screen.getByRole('button', { name: /confirmar/i })).not.toBeDisabled()
  })

  it('botão Cancelar fecha caixa de confirmação', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    fireEvent.click(screen.getByRole('button', { name: /desinstalar/i }))
    expect(screen.getByRole('button', { name: /confirmar/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /cancelar/i }))
    expect(screen.queryByRole('button', { name: /confirmar/i })).not.toBeInTheDocument()
  })
})

// ── Métricas renderizadas ─────────────────────────────────────────────────────

describe('MachineCard — métricas (tab expandida)', () => {
  function expandCard(container) {
    fireEvent.click(container.querySelector('.mc'))
  }

  it('exibe IP e MAC da máquina', () => {
    const { container } = render(<MachineCard
      machine={makeMachine({ ipInterno: '192.168.1.55', mac: 'AA:BB:CC:DD:EE:FF' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    expect(screen.getByText('192.168.1.55')).toBeInTheDocument()
    expect(screen.getByText('AA:BB:CC:DD:EE:FF')).toBeInTheDocument()
  })

  it('exibe versão do agente no badge compacto (sempre visível) e no painel expandido', () => {
    const { container } = render(<MachineCard machine={makeMachine({ agentVersion: '1.5.18' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    // Badge compacto já aparece antes de expandir o card.
    expect(screen.getByText('v1.5.18')).toBeInTheDocument()
    expandCard(container)
    // Painel expandido repete a versão (linha "Agente") — agora 2 ocorrências.
    expect(screen.getAllByText('v1.5.18')).toHaveLength(2)
  })

  it('badge de versão fica verde (em dia) quando igual à mais recente da frota', () => {
    render(<MachineCard machine={makeMachine({ agentVersion: '1.9.1' })} latestAgentVersion="1.9.1"
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    const badge = screen.getByText('v1.9.1')
    expect(badge).toHaveAttribute('title', expect.stringContaining('em dia com a frota'))
  })

  it('badge de versão fica amarelo (desatualizado) quando menor que a mais recente da frota', () => {
    render(<MachineCard machine={makeMachine({ agentVersion: '1.9.0' })} latestAgentVersion="1.9.1"
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    const badge = screen.getByText('v1.9.0')
    expect(badge).toHaveAttribute('title', expect.stringContaining('desatualizado'))
  })

  it('badge de versão fica neutro (desconhecido) quando não há latestAgentVersion — não finge "em dia"', () => {
    render(<MachineCard machine={makeMachine({ agentVersion: '1.9.0' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    const badge = screen.getByText('v1.9.0')
    expect(badge).toHaveAttribute('title', expect.stringContaining('versão da frota ainda desconhecida'))
  })

  it('não exibe badge quando agentVersion é mal-formado (não numérico)', () => {
    render(<MachineCard machine={makeMachine({ agentVersion: '1.9.1-rc1' })} latestAgentVersion="1.9.1"
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expect(screen.queryByText('v1.9.1-rc1')).not.toBeInTheDocument()
  })

  it('exibe barras de CPU, RAM e Disco', () => {
    const { container } = render(<MachineCard machine={makeMachine()}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    expect(screen.getByText('CPU')).toBeInTheDocument()
    expect(screen.getByText('RAM')).toBeInTheDocument()
    expect(screen.getByText('Disco')).toBeInTheDocument()
  })
})

// ── Acesso remoto ──────────────────────────────────────────────────────────

import { api } from '../api'

describe('MachineCard — acesso remoto', () => {
  // Botões Shadow/Normal moram na aba "🔐 Acesso Remoto" (não no action row
  // principal) — expandir o card não é suficiente, precisa clicar na aba.
  function expandCard(container) {
    fireEvent.click(container.querySelector('.mc'))
    fireEvent.click(screen.getByText('🔐 Acesso Remoto'))
  }

  beforeEach(() => {
    window.electronAPI = { openLiveSessionWindow: vi.fn() }
  })

  it('botões Shadow/Normal desabilitados quando a máquina está offline', () => {
    const { container } = render(<MachineCard machine={makeMachine({ status: 'offline' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)
    expect(screen.getByText('✍️ Shadow')).toBeDisabled()
    expect(screen.getByText('🖥 Normal')).toBeDisabled()
  })

  it('clicar em Normal chama api.live.start e abre a janela com os parâmetros da resposta', async () => {
    api.live.start.mockResolvedValue({ ok: true, sessionId: 'sess-1', mode: 'normal', dashboardToken: 'tok-xyz' })
    const { container } = render(<MachineCard machine={makeMachine({ id: 'mach-test', status: 'online' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)

    await act(async () => {
      fireEvent.click(screen.getByText('🖥 Normal'))
    })

    expect(api.live.start).toHaveBeenCalledWith('mach-test', 'normal')
    expect(window.electronAPI.openLiveSessionWindow).toHaveBeenCalledWith({
      sessionId: 'sess-1', machineId: 'mach-test', machineName: 'PC-BOH', mode: 'normal', dashboardToken: 'tok-xyz', serverUrl: expect.any(String),
    })
  })

  it('erro no start mostra mensagem e não abre janela', async () => {
    api.live.start.mockRejectedValue(new Error('Máquina não encontrada'))
    const { container } = render(<MachineCard machine={makeMachine({ status: 'online' })}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} />)
    expandCard(container)

    await act(async () => {
      fireEvent.click(screen.getByText('✍️ Shadow'))
    })

    expect(screen.getByText(/Máquina não encontrada/)).toBeInTheDocument()
    expect(window.electronAPI.openLiveSessionWindow).not.toHaveBeenCalled()
  })
})

// ── Selo IPBan ────────────────────────────────────────────────────────────────

describe('MachineCard — selo IPBan', () => {
  // Selo só aparece com o card aberto (fechado poluía a grade).
  function renderOpen(machine) {
    const utils = render(<MachineCard machine={machine} onCommand={noop} />)
    fireEvent.click(utils.container.querySelector('.mc'))
    return utils
  }

  it('não mostra o selo com o card fechado, mesmo com status ok', () => {
    render(<MachineCard machine={makeMachine({ ipbanStatus: 'ok', ipbanDetail: 'IPBan: running, Companion: running' })} onCommand={noop} />)
    expect(screen.queryByTestId('ipban-badge')).toBeNull()
  })

  it('some de novo ao fechar o card', () => {
    const { container } = renderOpen(makeMachine({ ipbanStatus: 'ok' }))
    expect(screen.getByTestId('ipban-badge')).toBeInTheDocument()
    fireEvent.click(container.querySelector('.mc'))
    expect(screen.queryByTestId('ipban-badge')).toBeNull()
  })

  it('mostra IPBan OK em verde quando os serviços rodam', () => {
    renderOpen(makeMachine({ ipbanStatus: 'ok', ipbanDetail: 'IPBan: running, Companion: running' }))
    const badge = screen.getByTestId('ipban-badge')
    expect(badge).toHaveTextContent('IPBan OK')
    expect(badge).toHaveStyle({ color: '#22c55e' })
    expect(badge).toHaveAttribute('title', 'IPBan: running, Companion: running')
  })

  it('mostra IPBan OFF em vermelho com o serviço parado no tooltip', () => {
    renderOpen(makeMachine({ ipbanStatus: 'off', ipbanDetail: 'IPBan: running, Companion: stopped' }))
    const badge = screen.getByTestId('ipban-badge')
    expect(badge).toHaveTextContent('IPBan OFF')
    expect(badge).toHaveStyle({ color: '#ef4444' })
    expect(badge.getAttribute('title')).toContain('Companion: stopped')
  })

  it.each([['absent'], [null], [undefined], ['valor-desconhecido'], ['constructor'], ['toString']])(
    'não mostra selo quando ipbanStatus=%s, nem com o card aberto', (ipbanStatus) => {
      renderOpen(makeMachine({ ipbanStatus }))
      expect(screen.queryByTestId('ipban-badge')).toBeNull()
    }
  )
})

// ── Recusa do servidor no menu do botão direito ───────────────────────────────

describe('MachineCard — erro ao mover, renomear e excluir', () => {
  const falha = () => vi.fn().mockRejectedValue(new Error('Este PC não tem o admin secret'))

  beforeEach(() => {
    vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })
  afterEach(() => vi.restoreAllMocks())

  function openMenu(props) {
    render(<MachineCard machine={makeMachine()} groupsList={[{ name: 'Tijuca' }]}
      onCommand={noop} onWol={noop} onMoveToGroup={noop} onDeleteMachine={noop} onRenameMachine={noop} {...props} />)
    fireEvent.contextMenu(screen.getByText('PC-BOH'))
  }

  it('mover avisa o erro', async () => {
    openMenu({ onMoveToGroup: falha() })
    await act(async () => { fireEvent.click(screen.getByText('Tijuca')) })
    expect(window.alert).toHaveBeenCalledWith('Erro: Este PC não tem o admin secret')
  })

  it('excluir avisa o erro', async () => {
    openMenu({ onDeleteMachine: falha() })
    await act(async () => { fireEvent.click(screen.getByText(/Excluir máquina/)) })
    expect(window.alert).toHaveBeenCalledWith('Erro: Este PC não tem o admin secret')
  })

  it('renomear avisa o erro', async () => {
    openMenu({ onRenameMachine: falha() })
    fireEvent.click(screen.getByText(/Renomear máquina/))
    const input = screen.getByDisplayValue('PC-BOH')
    fireEvent.change(input, { target: { value: 'Novo nome' } })
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }) })
    expect(window.alert).toHaveBeenCalledWith('Erro: Este PC não tem o admin secret')
  })

  it('sem erro não avisa nada', async () => {
    openMenu({ onMoveToGroup: vi.fn().mockResolvedValue() })
    await act(async () => { fireEvent.click(screen.getByText('Tijuca')) })
    expect(window.alert).not.toHaveBeenCalled()
  })
})
