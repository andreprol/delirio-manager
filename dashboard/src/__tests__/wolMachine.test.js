import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

vi.mock('../api', () => ({
  api: {
    getMachines: vi.fn(),
    getGroups: vi.fn(),
    wakeMachine: vi.fn(),
    sendCommand: vi.fn(),
  },
}))
vi.mock('../hooks/useWebSocket', () => ({ useWebSocket: vi.fn() }))

import { api } from '../api'
import { useMachines } from '../hooks/useMachines'

const MACHINES = [
  { id: 'alvo', location: 'Casa', status: 'offline', mac: 'AA:BB', ip_interno: '10.0.0.5' },
  { id: 'outro', location: 'Casa', status: 'online', mac: 'CC:DD', ip_interno: '192.168.1.9' },
]

async function setup() {
  api.getMachines.mockResolvedValue(MACHINES)
  api.getGroups.mockResolvedValue([])
  const hook = renderHook(() => useMachines())
  await act(async () => {})
  return hook
}

describe('wolMachine', () => {
  beforeEach(() => vi.clearAllMocks())

  it('chama api.wakeMachine com o id do alvo e nao envia comando pelo cliente', async () => {
    api.wakeMachine.mockResolvedValue({ commandId: 1, relayId: 'r', targetId: 'alvo' })
    const { result } = await setup()
    await act(async () => { await result.current.wolMachine('alvo') })
    expect(api.wakeMachine).toHaveBeenCalledWith('alvo')
    expect(api.sendCommand).not.toHaveBeenCalled()
    expect(result.current.machines.find(m => m.id === 'alvo').wolStatus).toBe('testing')
  })

  it('propaga a mensagem de erro do servidor sem marcar testing', async () => {
    api.wakeMachine.mockRejectedValue(new Error('Nenhuma máquina online na mesma rede para retransmitir o sinal'))
    const { result } = await setup()
    await expect(
      act(async () => { await result.current.wolMachine('alvo') })
    ).rejects.toThrow('Nenhuma máquina online na mesma rede')
    expect(result.current.machines.find(m => m.id === 'alvo').wolStatus).not.toBe('testing')
  })
})
