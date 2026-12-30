import { describe, it, expect } from 'vitest'
import { withHostname } from '../userAgent'

describe('withHostname', () => {
  it('acrescenta o nome do PC ao final', () => {
    expect(withHostname('DelirioManager/1.0.151', 'PC-BOH')).toBe('DelirioManager/1.0.151 PC/PC-BOH')
  })

  it('troca caractere que não cabe em cabeçalho HTTP', () => {
    expect(withHostname('X', 'JOSÉ PC\n1')).toBe('X PC/JOS__PC_1')
  })
})
