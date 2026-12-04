import { useState, useEffect, useMemo } from 'react'
import { api } from '../api'

function parseIpList(text) {
  return [...new Set(
    text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)
  )]
}

export function IpBlockModule({ onClose }) {
  const [stores, setStores] = useState([])
  const [blocked, setBlocked] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const [ipInput, setIpInput] = useState('')
  const [selectedStores, setSelectedStores] = useState('all') // 'all' | string[]
  const [blocking, setBlocking] = useState(false)

  const [searchIp, setSearchIp] = useState('')
  const [searchResult, setSearchResult] = useState(null)
  const [searching, setSearching] = useState(false)

  const [openStore, setOpenStore] = useState(null)

  async function load() {
    setLoading(true); setError(null)
    try {
      const [storeList, blockedList] = await Promise.all([api.ipBlock.getStores(), api.ipBlock.list()])
      setStores(storeList)
      setBlocked(blockedList)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  const blockedByStore = useMemo(() => {
    const map = {}
    for (const row of blocked) {
      if (!map[row.store_key]) map[row.store_key] = []
      map[row.store_key].push(row)
    }
    return map
  }, [blocked])

  function toggleStore(key) {
    setSelectedStores((prev) => {
      if (prev === 'all') return [key]
      if (prev.includes(key)) return prev.filter((k) => k !== key)
      return [...prev, key]
    })
  }

  async function handleBlock() {
    const ips = parseIpList(ipInput)
    if (!ips.length) return
    const targetLabel = selectedStores === 'all' ? 'TODAS as lojas' : `${selectedStores.length} loja(s) selecionada(s)`
    if (!window.confirm(`Bloquear ${ips.length} IP(s) em ${targetLabel}?\n\n${ips.join(', ')}`)) return

    setBlocking(true); setError(null)
    try {
      const resp = await api.ipBlock.block(ips.length === 1 ? ips[0] : ips, selectedStores)
      const failed = resp.results.filter((r) => !r.ok)
      setIpInput('')
      // load() reseta error no início -- recarregar ANTES de reportar a falha
      // parcial, senão o reload apaga a mensagem que acabamos de setar.
      await load()
      if (failed.length) {
        setError(`${failed.length} falha(s): ${failed.map((f) => `${f.ip}@${f.storeName}: ${f.error}`).join(' | ')}`)
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setBlocking(false)
    }
  }

  async function handleUnblock(ip, storeKey) {
    if (!window.confirm(`Desbloquear ${ip}?`)) return
    setError(null)
    try {
      const resp = await api.ipBlock.unblock(ip, [storeKey])
      const failed = resp.results.filter((r) => !r.ok)
      if (failed.length) setError(`Falha ao desbloquear: ${failed[0].error}`)
      await load()
    } catch (e) {
      setError(e.message)
    }
  }

  async function handleSearch() {
    const ip = searchIp.trim()
    if (!ip) return
    setSearching(true); setError(null); setSearchResult(null)
    try {
      setSearchResult(await api.ipBlock.search(ip))
    } catch (e) {
      setError(e.message)
    } finally {
      setSearching(false)
    }
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: '#0f0f19f0', zIndex: 9999, display: 'flex', flexDirection: 'column', fontFamily: 'monospace', color: '#e5e7eb' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 24px', borderBottom: '1px solid #1e1e30' }}>
        <div>🛡️ Bloqueio de IPs — pfSense das lojas</div>
        <button className="btn btn-secondary" onClick={onClose}>Fechar</button>
      </div>

      <div style={{ padding: 24, overflow: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: 24 }}>
        {error && <div className="test-result err">{error}</div>}

        {/* Buscar IP */}
        <section>
          <div style={{ fontWeight: 'bold', marginBottom: 8 }}>Buscar IP</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="form-input"
              placeholder="Ex: 194.165.16.166"
              value={searchIp}
              onChange={(e) => setSearchIp(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
            />
            <button className="btn btn-primary" onClick={handleSearch} disabled={searching}>Buscar</button>
          </div>
          {searchResult && (
            <div style={{ marginTop: 8 }}>
              {searchResult.length === 0
                ? <span style={{ color: '#718096' }}>Não bloqueado em nenhuma loja.</span>
                : (
                  <ul style={{ margin: 0, paddingLeft: 20 }}>
                    {searchResult.map((r) => (
                      <li key={r.store_key}>{r.store_name} — bloqueado desde {new Date(r.blocked_at).toLocaleString('pt-BR')}</li>
                    ))}
                  </ul>
                )}
            </div>
          )}
        </section>

        {/* Bloquear novo IP */}
        <section>
          <div style={{ fontWeight: 'bold', marginBottom: 8 }}>Bloquear IP(s)</div>
          <textarea
            className="form-input"
            style={{ width: '100%', minHeight: 70, fontFamily: 'monospace' }}
            placeholder="Um IP por linha (ou separados por vírgula/espaço)"
            value={ipInput}
            onChange={(e) => setIpInput(e.target.value)}
          />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8, alignItems: 'center' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <input type="radio" checked={selectedStores === 'all'} onChange={() => setSelectedStores('all')} />
              Todas as lojas
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <input type="radio" checked={selectedStores !== 'all'} onChange={() => setSelectedStores([])} />
              Escolher lojas
            </label>
          </div>
          {selectedStores !== 'all' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
              {stores.map((s) => (
                <label key={s.key} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input type="checkbox" checked={selectedStores.includes(s.key)} onChange={() => toggleStore(s.key)} />
                  {s.name}
                </label>
              ))}
            </div>
          )}
          <button
            className="btn btn-danger"
            style={{ marginTop: 12 }}
            onClick={handleBlock}
            disabled={blocking || !parseIpList(ipInput).length || (selectedStores !== 'all' && selectedStores.length === 0)}
          >
            {blocking ? '⏳ Bloqueando...' : '🚫 Bloquear'}
          </button>
        </section>

        {/* Lojas e IPs bloqueados */}
        <section>
          <div style={{ fontWeight: 'bold', marginBottom: 8 }}>Lojas</div>
          {loading ? <div>Carregando...</div> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {stores.map((s) => {
                const count = (blockedByStore[s.key] || []).length
                const isOpen = openStore === s.key
                return (
                  <div key={s.key} style={{ border: '1px solid #1e1e30', borderRadius: 4 }}>
                    <div
                      style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 12px', cursor: 'pointer' }}
                      onClick={() => setOpenStore(isOpen ? null : s.key)}
                    >
                      <span>{s.name}</span>
                      <span style={{ color: count ? '#e53e3e' : '#718096' }}>{count} IP(s) bloqueado(s)</span>
                    </div>
                    {isOpen && (
                      <div style={{ padding: '0 12px 12px' }}>
                        {!count
                          ? <div style={{ color: '#718096' }}>Nenhum IP bloqueado nesta loja.</div>
                          : (
                            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                              <tbody>
                                {blockedByStore[s.key].map((row) => (
                                  <tr key={row.ip}>
                                    <td>{row.ip}</td>
                                    <td style={{ color: '#718096' }}>{new Date(row.blocked_at).toLocaleString('pt-BR')}</td>
                                    <td>
                                      <button className="btn btn-danger" onClick={() => handleUnblock(row.ip, s.key)}>Desbloquear</button>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
