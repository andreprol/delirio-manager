import { useState, useEffect, useRef } from 'react'
import { api, getAdminSecret } from '../api'

const REFRESH_POLL_INTERVAL_MS  = 5000
const REFRESH_POLL_MAX_ATTEMPTS = 30
const REBOOT_RELOAD_DELAY_MS   = 90000

const IP_TO_STORE = {
  '192.168.15.151': 'Gávea',
  '192.168.14.151': 'Metropolitano',
  '192.168.12.151': 'Bshop',
  '192.168.0.151':  'Assembleia',
  '192.168.13.151': 'Città',
  '192.168.18.151': 'Ipanema',
  '192.168.16.151': 'Rio Sul',
  '192.168.20.151': 'Tijuca',
  '192.168.10.150': 'Niterói',
}

const CLOCK_IPS = Object.keys(IP_TO_STORE)

// Relogios que ja vao ganhar o Shelly: mostram o botao de reinicio DESABILITADO
// enquanto o Shelly nao estiver instalado/cadastrado no clock-proxy (pedido do
// Andre 20/12/2026 — so o Metropolitano por enquanto, piloto).
const REBOOT_PREVIEW_IPS = new Set(['192.168.14.151'])

const styles = {
  container: {
    padding: '16px',
    background: 'var(--bg, #181c20)',
    color: 'var(--text, #e2e8f0)',
    fontFamily: 'inherit',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: '16px',
    flexWrap: 'wrap',
    gap: '8px',
  },
  title: {
    fontSize: '15px',
    fontWeight: 700,
    color: 'var(--text, #e2e8f0)',
    margin: 0,
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    flexWrap: 'wrap',
  },
  summary: {
    fontSize: '13px',
    color: 'var(--text-muted, #94a3b8)',
  },
  summaryCount: {
    fontWeight: 700,
    color: 'var(--green, #4ade80)',
  },
  summaryCountBad: {
    fontWeight: 700,
    color: 'var(--red, #f87171)',
  },
  timestamp: {
    fontSize: '11px',
    color: 'var(--text-muted, #64748b)',
  },
  verifyBtn: {
    padding: '6px 14px',
    background: 'var(--accent, #3b82f6)',
    color: '#fff',
    border: 'none',
    borderRadius: '6px',
    fontSize: '13px',
    fontWeight: 600,
    cursor: 'pointer',
    transition: 'opacity 0.15s',
  },
  verifyBtnLoading: {
    opacity: 0.6,
    cursor: 'not-allowed',
  },
  errorBanner: {
    background: 'rgba(248,113,113,0.12)',
    border: '1px solid var(--red, #f87171)',
    borderRadius: '8px',
    padding: '10px 14px',
    marginBottom: '14px',
    fontSize: '13px',
    color: 'var(--red, #f87171)',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(3, 1fr)',
    gap: '12px',
  },
  card: {
    background: 'var(--card-bg, #1e2530)',
    border: '1px solid var(--border, #2d3748)',
    borderRadius: '10px',
    padding: '14px',
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    minWidth: 0,
  },
  cardReachable: {
    borderColor: 'rgba(74,222,128,0.35)',
  },
  cardUnreachable: {
    borderColor: 'rgba(248,113,113,0.35)',
  },
  cardSkeleton: {
    background: 'var(--card-bg, #1e2530)',
    border: '1px solid var(--border, #2d3748)',
    borderRadius: '10px',
    padding: '14px',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    minWidth: 0,
  },
  skeletonLine: (width, height = 12) => ({
    background: 'var(--border, #2d3748)',
    borderRadius: '4px',
    height: `${height}px`,
    width,
    animation: 'pulse 1.4s ease-in-out infinite',
  }),
  cardHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  storeName: {
    fontWeight: 700,
    fontSize: '14px',
    color: 'var(--text, #e2e8f0)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  statusIcon: {
    fontSize: '16px',
    flexShrink: 0,
  },
  ip: {
    fontSize: '11px',
    color: 'var(--text-muted, #64748b)',
    fontFamily: 'monospace',
  },
  responseTime: {
    fontSize: '12px',
    color: 'var(--green, #4ade80)',
    fontWeight: 600,
  },
  errorMsg: {
    fontSize: '11px',
    color: 'var(--red, #f87171)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  markNewBtn: {
    marginTop: '4px',
    padding: '4px 8px',
    background: 'transparent',
    color: 'var(--text-muted, #94a3b8)',
    border: '1px solid var(--border, #2d3748)',
    borderRadius: '6px',
    fontSize: '11px',
    cursor: 'pointer',
    alignSelf: 'flex-start',
  },
  armedBadge: {
    marginTop: '4px',
    fontSize: '11px',
    color: 'var(--accent, #3b82f6)',
    fontWeight: 600,
  },
  markNewError: {
    fontSize: '10px',
    color: 'var(--red, #f87171)',
    marginTop: '2px',
  },
  refreshBtn: {
    marginTop: '4px',
    padding: '4px 8px',
    background: 'transparent',
    color: 'var(--text-muted, #94a3b8)',
    border: '1px solid var(--border, #2d3748)',
    borderRadius: '6px',
    fontSize: '11px',
    cursor: 'pointer',
    alignSelf: 'flex-start',
  },
  rebootBtn: {
    marginTop: '4px',
    padding: '4px 8px',
    background: 'transparent',
    color: 'var(--red, #f87171)',
    border: '1px solid rgba(248,113,113,0.5)',
    borderRadius: '6px',
    fontSize: '11px',
    cursor: 'pointer',
    alignSelf: 'flex-start',
  },
  rebootBtnDisabled: {
    marginTop: '4px',
    padding: '4px 8px',
    background: 'transparent',
    color: 'var(--text-muted, #94a3b8)',
    border: '1px dashed var(--border, #2d3748)',
    borderRadius: '6px',
    fontSize: '11px',
    cursor: 'not-allowed',
    opacity: 0.6,
    alignSelf: 'flex-start',
  },
  rebootMsg: {
    fontSize: '10px',
    color: 'var(--text-muted, #94a3b8)',
    marginTop: '2px',
  },
  rebootMsgError: {
    fontSize: '10px',
    color: 'var(--red, #f87171)',
    marginTop: '2px',
  },
  refreshMsg: {
    fontSize: '10px',
    color: 'var(--accent, #3b82f6)',
    marginTop: '2px',
  },
}

function SkeletonCard() {
  return (
    <div style={styles.cardSkeleton}>
      <div style={styles.cardHeader}>
        <div style={styles.skeletonLine('60%', 13)} />
        <div style={styles.skeletonLine('16px', 16)} />
      </div>
      <div style={styles.skeletonLine('45%', 10)} />
      <div style={styles.skeletonLine('35%', 10)} />
    </div>
  )
}

function ClockCard({ clock, isArmed, isPending, markError, onMarkNew, isRefreshing, anyRefreshing, refreshMsg, onForceRefresh, isRebooting, rebootMsg, onReboot }) {
  const storeName = IP_TO_STORE[clock.ip] || clock.ip
  const cardStyle = {
    ...styles.card,
    ...(clock.reachable ? styles.cardReachable : styles.cardUnreachable),
  }

  function handleMarkNew() {
    const confirmed = window.confirm(
      `Confirma que o relógio ${storeName} (${clock.ip}) foi fisicamente substituído?\n\nIsso faz a próxima leitura de funcionários ignorar a checagem de segurança contra queda repentina — use só depois de trocar o hardware.`
    )
    if (!confirmed) return
    onMarkNew(clock.ip)
  }

  function handleReboot() {
    const confirmed = window.confirm(
      `Cortar a energia do relógio ${storeName} (${clock.ip}) por 10 segundos?\n\nO relógio volta sozinho em 1 a 2 minutos. Use só se ele estiver travado.`
    )
    if (!confirmed) return
    onReboot(clock.ip)
  }

  return (
    <div style={cardStyle}>
      <div style={styles.cardHeader}>
        <span style={styles.storeName}>{storeName}</span>
        <span style={styles.statusIcon}>{clock.reachable ? '✅' : '❌'}</span>
      </div>
      <span style={styles.ip}>{clock.ip}</span>
      {clock.reachable
        ? <span style={styles.responseTime}>{clock.responseTimeMs}ms</span>
        : <span style={styles.errorMsg} title={clock.error}>{clock.error || 'Sem resposta'}</span>
      }
      {clock.isPlaceholder
        ? <span style={styles.markNewError}>Aguardando o relógio responder</span>
        : isArmed
          ? <span style={styles.armedBadge}>🆕 aguardando releitura</span>
          : <button style={styles.markNewBtn} onClick={handleMarkNew} disabled={isPending}>
              {isPending ? 'Marcando…' : '🆕 Marcar como relógio novo'}
            </button>
      }
      {markError && <span style={styles.markNewError}>{markError}</span>}
      {!clock.isPlaceholder && clock.reachable && (
        <button style={styles.refreshBtn} onClick={() => onForceRefresh(clock.ip)} disabled={isRefreshing || anyRefreshing}>
          {isRefreshing ? 'Forçando releitura…' : '🔄 Forçar releitura de funcionários'}
        </button>
      )}
      {refreshMsg && <span style={styles.refreshMsg}>{refreshMsg}</span>}
      {/* Sem X-Admin-Secret configurado o servidor recusaria (401): nem mostra o botao. */}
      {clock.rebootAvailable === true && !!getAdminSecret() && (
        <button style={styles.rebootBtn} onClick={handleReboot} disabled={isRebooting}>
          {isRebooting ? 'Reiniciando…' : '⏻ Reiniciar relógio'}
        </button>
      )}
      {clock.rebootAvailable !== true && REBOOT_PREVIEW_IPS.has(clock.ip) && !!getAdminSecret() && (
        <button
          style={styles.rebootBtnDisabled}
          disabled
          title="Aguardando a instalação do Shelly neste relógio"
        >
          ⏻ Reiniciar relógio (aguardando Shelly)
        </button>
      )}
      {rebootMsg && (
        <span style={rebootMsg.isError ? styles.rebootMsgError : styles.rebootMsg}>{rebootMsg.text}</span>
      )}
    </div>
  )
}

export function ClockStatusGrid() {
  const [data, setData]       = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState(null)
  const [armedIps, setArmedIps]   = useState(new Set())
  const [markErrors, setMarkErrors] = useState({})
  const [pendingIps, setPendingIps] = useState(new Set())
  const [refreshingIps, setRefreshingIps] = useState(new Set())
  const [refreshMsgs, setRefreshMsgs]     = useState({})
  const [rebootingIps, setRebootingIps] = useState(new Set())
  const [rebootMsgs, setRebootMsgs]       = useState({})
  const mountedRef = useRef(true)
  const reloadTimersRef = useRef(new Set())
  useEffect(() => () => {
    mountedRef.current = false
    reloadTimersRef.current.forEach(clearTimeout)
    reloadTimersRef.current.clear()
  }, [])

  async function fetchStatus() {
    setLoading(true)
    setError(null)
    try {
      const result = await api.rh.getClockStatus()
      setData(result)
      if (Array.isArray(result?.armed)) {
        setArmedIps(new Set(result.armed))
      }
    } catch (err) {
      setError(err.message || 'Não foi possível conectar ao clock-proxy.')
    } finally {
      setLoading(false)
    }
  }

  async function handleMarkNew(ip) {
    if (pendingIps.has(ip)) return
    setMarkErrors(prev => ({ ...prev, [ip]: null }))
    setPendingIps(prev => new Set(prev).add(ip))
    try {
      await api.rh.markClockNew(ip)
      setArmedIps(prev => new Set(prev).add(ip))
    } catch (err) {
      setMarkErrors(prev => ({ ...prev, [ip]: err.message || 'Falha ao marcar relógio como novo.' }))
    } finally {
      setPendingIps(prev => {
        const next = new Set(prev)
        next.delete(ip)
        return next
      })
    }
  }

  // Serializado globalmente: getEmployees()._pending reflete o job único e
  // compartilhado do clock-proxy (não é por IP) — rodar 2 "forçar releitura"
  // ao mesmo tempo faria o polling de um IP ler a conclusão do scan do outro.
  async function handleForceRefresh(ip) {
    if (refreshingIps.size > 0) return
    setRefreshMsgs(prev => ({ ...prev, [ip]: null }))
    setRefreshingIps(prev => new Set(prev).add(ip))
    try {
      await api.rh.refreshClocks([ip])
      let attempts = 0
      let done = false
      while (attempts < REFRESH_POLL_MAX_ATTEMPTS && !done) {
        await new Promise(r => setTimeout(r, REFRESH_POLL_INTERVAL_MS))
        if (!mountedRef.current) return
        const result = await api.rh.getEmployees()
        if (!result._pending) done = true
        attempts++
      }
      if (!mountedRef.current) return
      setRefreshMsgs(prev => ({
        ...prev,
        [ip]: done ? 'Releitura concluída — confira a aba Funcionários' : 'Ainda processando — confira a aba Funcionários em instantes',
      }))
    } catch (err) {
      if (!mountedRef.current) return
      setRefreshMsgs(prev => ({ ...prev, [ip]: err.message || 'Falha ao forçar releitura.' }))
    } finally {
      if (mountedRef.current) {
        setRefreshingIps(prev => {
          const next = new Set(prev)
          next.delete(ip)
          return next
        })
      }
    }
  }

  async function handleReboot(ip) {
    if (rebootingIps.has(ip)) return
    setRebootMsgs(prev => ({ ...prev, [ip]: null }))
    setRebootingIps(prev => new Set(prev).add(ip))
    try {
      await api.rh.rebootClock(ip)
      if (!mountedRef.current) return
      const hhmm = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
      setRebootMsgs(prev => ({
        ...prev,
        [ip]: { text: `Energia cortada às ${hhmm}. O relógio volta em 1 a 2 minutos.` },
      }))
      const timer = setTimeout(() => {
        reloadTimersRef.current.delete(timer)
        if (mountedRef.current) fetchStatus()
      }, REBOOT_RELOAD_DELAY_MS)
      reloadTimersRef.current.add(timer)
    } catch (err) {
      if (!mountedRef.current) return
      setRebootMsgs(prev => ({
        ...prev,
        [ip]: { text: err.message || 'Falha ao reiniciar o relógio.', isError: true },
      }))
    } finally {
      if (mountedRef.current) {
        setRebootingIps(prev => {
          const next = new Set(prev)
          next.delete(ip)
          return next
        })
      }
    }
  }

  useEffect(() => { fetchStatus() }, [])

  const reachable = data?.reachable ?? 0
  const total     = data?.total     ?? CLOCK_IPS.length
  const allGood   = !loading && !error && reachable === total

  const timestampStr = data?.timestamp
    ? new Date(data.timestamp).toLocaleString('pt-BR')
    : null

  const clocks = data?.clocks ?? []

  // Ensure all known IPs appear (fill missing ones from the response)
  const knownIps = new Set(clocks.map(c => c.ip))
  const fullClocks = [
    ...clocks,
    ...CLOCK_IPS.filter(ip => !knownIps.has(ip)).map(ip => ({
      ip,
      reachable: false,
      responseTimeMs: null,
      error: 'Sem dados',
      isPlaceholder: true,
    })),
  ]

  return (
    <div style={styles.container}>
      <style>{`@keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.4} }`}</style>

      <div style={styles.header}>
        <h3 style={styles.title}>Relógios de Ponto</h3>
        <div style={styles.headerRight}>
          {!loading && !error && (
            <span style={styles.summary}>
              <span style={allGood ? styles.summaryCount : styles.summaryCountBad}>
                {reachable}
              </span>
              <span style={styles.summary}>/{total} online</span>
            </span>
          )}
          {timestampStr && (
            <span style={styles.timestamp}>Verificado: {timestampStr}</span>
          )}
          <button
            style={{ ...styles.verifyBtn, ...(loading ? styles.verifyBtnLoading : {}) }}
            onClick={fetchStatus}
            disabled={loading}
          >
            {loading ? 'Verificando…' : 'Verificar'}
          </button>
        </div>
      </div>

      {error && (
        <div style={styles.errorBanner}>
          <span>⚠️</span>
          <span>clock-proxy indisponível: {error}</span>
        </div>
      )}

      <div style={styles.grid}>
        {loading
          ? CLOCK_IPS.map(ip => <SkeletonCard key={ip} />)
          : fullClocks.map(clock => (
              <ClockCard
                key={clock.ip}
                clock={clock}
                isArmed={armedIps.has(clock.ip)}
                isPending={pendingIps.has(clock.ip)}
                markError={markErrors[clock.ip]}
                onMarkNew={handleMarkNew}
                isRefreshing={refreshingIps.has(clock.ip)}
                anyRefreshing={refreshingIps.size > 0 && !refreshingIps.has(clock.ip)}
                refreshMsg={refreshMsgs[clock.ip]}
                onForceRefresh={handleForceRefresh}
                isRebooting={rebootingIps.has(clock.ip)}
                rebootMsg={rebootMsgs[clock.ip]}
                onReboot={handleReboot}
              />
            ))
        }
      </div>
    </div>
  )
}
