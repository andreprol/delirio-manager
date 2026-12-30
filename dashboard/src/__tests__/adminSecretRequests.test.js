import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { api, setAdminSecret } from '../api'

const RECUSA = 'X-Admin-Secret inválido ou não configurado'

function respond(status, body) {
  fetch.mockResolvedValue({ status, ok: status < 400, statusText: 'x', text: async () => JSON.stringify(body), json: async () => body })
}
const sentHeaders = () => fetch.mock.calls[0][1].headers

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
  setAdminSecret('segredo-123')
  respond(200, { ok: true })
})
afterEach(() => {
  setAdminSecret('')
  vi.unstubAllGlobals()
})

const ACOES = [
  ['reiniciar/desligar', () => api.sendCommand('m1', 'reboot', {})],
  ['ligar',              () => api.wakeMachine('m1')],
  ['editar máquina',     () => api.updateMachine('m1', { displayName: 'X' })],
  ['excluir máquina',    () => api.deleteMachine('m1')],
  ['buscar Aloha',       () => api.aloha.scan('m1')],
  ['configurações',      () => api.updateSettings({ autoWake: { enabled: true } })],
]

describe.each(ACOES)('%s', (_label, call) => {
  it('envia o admin secret', async () => {
    await call()
    expect(sentHeaders()['X-Admin-Secret']).toBe('segredo-123')
  })

  it('PC sem admin secret: a mensagem diz onde digitar', async () => {
    setAdminSecret('')
    respond(401, { error: RECUSA })
    await expect(call()).rejects.toThrow('Este PC não tem o admin secret. Digite em ⚙ Config e salve.')
  })

  it('admin secret errado: a mensagem manda conferir', async () => {
    respond(401, { error: RECUSA })
    await expect(call()).rejects.toThrow('Admin secret errado. Confira em ⚙ Config.')
  })
})

describe('outras respostas', () => {
  it('não manda o admin secret para consultas abertas', async () => {
    await api.getSettings()
    expect(sentHeaders()).not.toHaveProperty('X-Admin-Secret')
  })

  it('401 da chave interna mantém a mensagem do servidor', async () => {
    respond(401, { error: 'Unauthorized' })
    await expect(api.rh.rebootClock('10.0.0.1')).rejects.toThrow('Unauthorized')
  })

  it('erro que não é de senha continua igual', async () => {
    respond(409, { error: 'Máquina já está online' })
    await expect(api.wakeMachine('m1')).rejects.toThrow('Máquina já está online')
  })
})
