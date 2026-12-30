import { useState, useEffect, useRef } from 'react'
import { EventsTab } from './EventsTab'
import { InsightsTab } from './InsightsTab'
import { api, getServerUrl } from '../api'
import { getVersionBadgeStatus } from '../versionCompare'

const STATUS_COLOR = { online: '#22c55e', offline: '#ef4444', unknown: '#6b7280' }
const STATUS_LABEL = { online: 'Online', offline: 'Offline', unknown: 'Desconhecido' }

// Selo do IPBan SaaS (produto separado). 'absent'/null = não instalado ou
// agent antigo que não reporta -- sem selo.
const IPBAN_BADGE = {
  ok:  { color: '#22c55e', label: 'IPBan OK' },
  off: { color: '#ef4444', label: 'IPBan OFF' },
}

const WOL_BADGE = {
  unknown:          null,
  driver_disabled:  { color: '#ef4444', label: 'WoL ✗',     title: 'Driver Windows desabilitado — agente tentou habilitar' },
  driver_enabled:   { color: '#f59e0b', label: 'WoL ○',      title: 'Driver OK — WoL não testado. Desligue e Ligue para testar.' },
  testing:          { color: '#f59e0b', label: 'WoL …',       title: 'Teste em andamento' },
  wol_confirmed:    { color: '#22c55e', label: 'WoL ✓',       title: 'Wake-on-LAN confirmado e funcionando' },
  bios_needed:      { color: '#f59e0b', label: 'WoL ⚠ BIOS', title: 'Driver OK mas BIOS precisa ser configurado. Verifique alertas.' },
  wol_auto_testing: { color: '#22c55e', label: 'WoL ✓',       title: 'Wake-on-LAN confirmado — tentando ligar remotamente…' },
}

const DR_BADGE = {
  not_installed: null,
  pending:    { color: '#f59e0b', label: 'DR ⏳', title: 'Configuração DR em andamento...' },
  configured: { color: '#22c55e', label: 'DR ✓',  title: 'Bare metal recovery ativo' },
  error:      { color: '#ef4444', label: 'DR ✗',  title: 'Erro no backup — verificar logs' },
}

export function MachineCard({ machine, onCommand, onWol, onMoveToGroup, onDeleteMachine, onRenameMachine, groupsList = [], latestAgentVersion = null }) {
  const [expanded,    setExpanded]    = useState(false)
  const [confirmCmd,  setConfirmCmd]  = useState(null)
  const [confirmText, setConfirmText] = useState('')
  const [loading,     setLoading]     = useState(false)
  const [contextMenu, setContextMenu] = useState(null)
  const [activeTab,     setActiveTab]     = useState('metrics')
  // Object.hasOwn: 'constructor'/'toString' vindos do servidor não casam o prototype.
  const ipbanBadge = Object.hasOwn(IPBAN_BADGE, machine.ipbanStatus ?? '') ? IPBAN_BADGE[machine.ipbanStatus] : null
  const [eventsUnread,  setEventsUnread]  = useState(machine.winEventsUnread || 0)
  const [insightsUnread, setInsightsUnread] = useState(0)
  const [drLoading, setDrLoading] = useState(false)
  const [drMsg,     setDrMsg]     = useState(null)
  const [liveLoading, setLiveLoading] = useState(false)
  const [liveError,   setLiveError]   = useState(null)
  const [editingName, setEditingName] = useState(false)
  const [nameInput,   setNameInput]   = useState('')
  const nameInputRef = useRef(null)

  const menuRef = useRef(null)

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [contextMenu])

  useEffect(() => {
    if (editingName) nameInputRef.current?.focus()
  }, [editingName])

  async function runMenuAction(action) {
    try { await action() }
    catch (err) { alert(`Erro: ${err.message}`) }
  }

  function startRename() {
    setNameInput(machine.displayName || machine.hostname)
    setEditingName(true)
    setContextMenu(null)
  }

  function confirmRename() {
    const name = nameInput.trim()
    if (name && name !== (machine.displayName || machine.hostname)) {
      runMenuAction(() => onRenameMachine?.(machine.id, name))
    }
    setEditingName(false)
  }

  function handleRightClick(e) {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({ x: e.clientX, y: e.clientY })
  }

  const m       = machine.lastMetrics || {}
  const status  = machine.status || 'unknown'
  const isCrit  = machine.critica
  const color   = STATUS_COLOR[status]

  const ramPct  = m.ramTotalMB > 0 ? ((m.ramTotalMB - m.ramFreeMB) / m.ramTotalMB) * 100 : 0
  const diskPct = m.diskTotalGB > 0 ? ((m.diskTotalGB - m.diskFreeGB) / m.diskTotalGB) * 100 : 0

  const lastSeen = machine.lastSeen
    ? new Date(machine.lastSeen).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : '--:--'

  function formatDuration(fromIso) {
    if (!fromIso) return null
    const diffMs  = Date.now() - new Date(fromIso).getTime()
    const diffMin = Math.floor(diffMs / 60000)
    if (diffMin < 1) return 'agora'
    if (diffMin < 60) return `${diffMin}min`
    const h = Math.floor(diffMin / 60)
    const d = Math.floor(h / 24)
    if (d > 0) return `${d}d ${h % 24}h`
    return `${h}h ${diffMin % 60}min`
  }

  const [, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick(n => n + 1), 60000)
    return () => clearInterval(t)
  }, [])

  const onlineDuration  = status === 'online'  && machine.onlineSince ? formatDuration(machine.onlineSince) : null
  const offlineDuration = status === 'offline' && machine.lastSeen    ? formatDuration(machine.lastSeen)   : null

  async function handleCommand(type) {
    if (type === 'uninstall' || (isCrit && ['reboot','shutdown'].includes(type))) {
      setConfirmCmd(type); setConfirmText(''); return
    }
    await execCommand(type)
  }

  async function handleDRSetup() {
    setDrLoading(true); setDrMsg(null)
    try {
      await api.dr.setup(machine.id)
      setDrMsg('Configurando DR... aguarde o próximo heartbeat (~30s).')
    } catch (e) {
      setDrMsg('Erro: ' + (e.message || 'falhou'))
    } finally { setDrLoading(false) }
  }

  async function handleBackupNow() {
    setDrLoading(true); setDrMsg(null)
    try {
      await api.dr.backupNow(machine.id)
      setDrMsg('Backup iniciado. Acompanhe o status no próximo heartbeat.')
    } catch (e) {
      setDrMsg('Erro: ' + (e.message || 'falhou'))
    } finally { setDrLoading(false) }
  }

  async function handleStartLiveSession(mode) {
    setLiveLoading(true); setLiveError(null)
    try {
      const resp = await api.live.start(machine.id, mode)
      window.electronAPI?.openLiveSessionWindow({
        sessionId: resp.sessionId,
        machineId: machine.id,
        machineName: machine.displayName || machine.hostname || machine.id,
        mode: resp.mode,
        dashboardToken: resp.dashboardToken,
        serverUrl: getServerUrl(),
      })
    } catch (e) {
      setLiveError(e.message || 'falhou')
    } finally {
      setLiveLoading(false)
    }
  }

  async function execCommand(type, confirmVal) {
    setLoading(true)
    try { await onCommand(machine.id, type, {}, confirmVal) }
    catch (err) { alert(`Erro: ${err.message}`) }
    finally { setLoading(false); setConfirmCmd(null) }
  }

  const confirmId = confirmCmd === 'uninstall'
    ? (machine.displayName || machine.id)
    : machine.id

  return (
    <>
    <div
      className={`mc ${status} ${isCrit ? 'mc-crit' : ''} ${expanded ? 'mc-open' : ''}`}
      onClick={() => !confirmCmd && setExpanded(e => !e)}
      onContextMenu={handleRightClick}
    >
      {/* ── Linha compacta (sempre visível) ── */}
      <div className="mc-row">
        <span className="mc-dot" style={{ background: color }} />
        {editingName ? (
          <input
            ref={nameInputRef}
            className="mc-name-input"
            value={nameInput}
            onChange={e => setNameInput(e.target.value)}
            onBlur={confirmRename}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); confirmRename() }
              if (e.key === 'Escape') { e.preventDefault(); setEditingName(false) }
            }}
            onClick={e => e.stopPropagation()}
          />
        ) : (
          <span
            className="mc-name"
            title={`${machine.hostname} — duplo clique para renomear`}
            onDoubleClick={e => { e.stopPropagation(); startRename() }}
          >
            {machine.displayName || machine.hostname}
          </span>
        )}
        {isCrit && <span className="mc-badge-crit">CRIT</span>}
        {machine.pendingCommand && <span className="mc-badge-pend">…</span>}
        {(() => {
          const isOfflineConfirmed = machine.wolEverConfirmed && machine.status === 'offline'
          const badge = isOfflineConfirmed
            ? WOL_BADGE.wol_confirmed
            : WOL_BADGE[machine.wolStatus]
          if (!badge) return null
          return (
            <span
              style={{
                fontSize: '10px',
                padding: '1px 5px',
                borderRadius: '4px',
                background: badge.color + '22',
                color: badge.color,
                border: `1px solid ${badge.color}55`,
                cursor: 'default',
                marginLeft: '4px',
              }}
              title={badge.title}
            >
              {badge.label}
            </span>
          )
        })()}
        {/* Selo IPBan só com o card aberto: fechado polui a grade (pedido do André 14/12). */}
        {expanded && ipbanBadge && (
          <span
            data-testid="ipban-badge"
            title={machine.ipbanDetail || ''}
            style={{
              fontSize: '10px', padding: '1px 5px', borderRadius: '4px', cursor: 'default',
              marginLeft: '4px',
              background: ipbanBadge.color + '22',
              color: ipbanBadge.color,
              border: `1px solid ${ipbanBadge.color}55`,
            }}
          >{ipbanBadge.label}</span>
        )}
        {DR_BADGE[machine.dr_setup] && (
          <span
            title={DR_BADGE[machine.dr_setup].title}
            style={{
              fontSize: '0.7em', padding: '1px 6px', borderRadius: 4, cursor: 'default',
              background: DR_BADGE[machine.dr_setup].color + '22',
              color: DR_BADGE[machine.dr_setup].color,
              border: `1px solid ${DR_BADGE[machine.dr_setup].color}44`,
            }}
          >{DR_BADGE[machine.dr_setup].label}</span>
        )}
        {(() => {
          const badge = getVersionBadgeStatus(machine.agentVersion, latestAgentVersion)
          if (!badge) return null
          return (
            <span
              className="mc-version-badge"
              title={badge.tooltip}
              style={{
                fontSize: '10px',
                padding: '1px 5px',
                borderRadius: '4px',
                background: badge.color + '22',
                color: badge.color,
                border: `1px solid ${badge.color}44`,
                cursor: 'default',
                marginLeft: '4px',
              }}
            >
              v{machine.agentVersion}
            </span>
          )
        })()}
        <span className="mc-status" style={{ color }}>{STATUS_LABEL[status]}</span>
      </div>

      {/* ── Painel expandido ── */}
      {expanded && (
        <div className="mc-detail" onClick={e => e.stopPropagation()}>
          <div className="mc-tabs">
            <button
              className={`mc-tab ${activeTab === 'metrics' ? 'mc-tab-active' : ''}`}
              onClick={() => setActiveTab('metrics')}
            >Métricas</button>
            <button
              className={`mc-tab ${activeTab === 'events' ? 'mc-tab-active' : ''}`}
              onClick={() => setActiveTab('events')}
            >
              Eventos
              {eventsUnread > 0 && (
                <span className="tab-badge">{eventsUnread}</span>
              )}
            </button>
            <button
              className={`mc-tab ${activeTab === 'insights' ? 'mc-tab-active' : ''}`}
              onClick={() => setActiveTab('insights')}
            >
              ✨ Insights
              {insightsUnread > 0 && <span className="tab-badge">{insightsUnread}</span>}
            </button>
            <button onClick={() => setActiveTab('dr')}
              style={{ background: activeTab === 'dr' ? '#6366f120' : 'transparent', color: activeTab === 'dr' ? '#818cf8' : '#888', border: 'none', padding: '4px 10px', cursor: 'pointer', borderRadius: 4, fontSize: '0.8em' }}>
              🔒 DR
            </button>
            <button onClick={() => setActiveTab('acesso-remoto')}
              style={{ background: activeTab === 'acesso-remoto' ? '#6366f120' : 'transparent', color: activeTab === 'acesso-remoto' ? '#818cf8' : '#888', border: 'none', padding: '4px 10px', cursor: 'pointer', borderRadius: 4, fontSize: '0.8em' }}>
              🔐 Acesso Remoto
            </button>
          </div>

          {activeTab === 'metrics' && (
            <>
              <div className="mc-info-grid">
                <span className="mc-info-label">IP</span>
                <span>{machine.ipInterno || '—'}</span>
                <span className="mc-info-label">MAC</span>
                <span>{machine.mac || '—'}</span>
                {machine.wolStatus && machine.wolStatus !== 'unknown' && (() => {
                  const badge = WOL_BADGE[machine.wolStatus]
                  if (!badge) return null
                  return (
                    <>
                      <span className="mc-info-label">WoL</span>
                      <span style={{ color: badge.color }} title={badge.title}>
                        {badge.label}
                        {machine.wolStatus === 'bios_needed' && machine.motherboard && (
                          <span style={{ color: '#6b7280', fontSize: '11px', marginLeft: '4px' }}>
                            ({machine.motherboard.split('|')[0]})
                          </span>
                        )}
                      </span>
                    </>
                  )
                })()}
                {status === 'online' && onlineDuration && (
                  <>
                    <span className="mc-info-label">Online há</span>
                    <span style={{ color: 'var(--green)' }}>{onlineDuration}</span>
                  </>
                )}
                {status === 'offline' && offlineDuration && (
                  <>
                    <span className="mc-info-label">Offline há</span>
                    <span style={{ color: 'var(--red)' }}>{offlineDuration}</span>
                  </>
                )}
                {!onlineDuration && !offlineDuration && (
                  <>
                    <span className="mc-info-label">Visto</span>
                    <span>{lastSeen}</span>
                  </>
                )}
                {machine.osVersion && (() => {
                  const v = machine.osVersion
                  const color = v.includes('Windows 11') ? 'var(--green)' : v.includes('Windows 10') ? 'var(--red)' : 'var(--text)'
                  return (
                    <>
                      <span className="mc-info-label">SO</span>
                      <span style={{ color, fontSize: '11px' }} title={v}>{v}</span>
                    </>
                  )
                })()}
                <span className="mc-info-label">Agente</span>
                <span>v{machine.agentVersion || '?'}</span>
                <span className="mc-info-label">Uptime</span>
                <span>{m.uptimeH != null ? `${Math.round(m.uptimeH)}h` : '—'}</span>
              </div>

              <div className="mc-metrics">
                <MetricBar label="CPU"   pct={m.cpuPct || 0} />
                <MetricBar label="RAM"   pct={ramPct} />
                <MetricBar label="Disco" pct={diskPct} />
                <div className="mc-temps">
                  {m.cpuTempC > 0 && (
                    <span className="mc-temp-item">
                      CPU <span style={{ color: m.cpuTempC > 60 ? 'var(--red)' : m.cpuTempC >= 50 ? 'var(--yellow)' : 'var(--green)' }}>
                        {Math.round(m.cpuTempC)}°C
                      </span>
                    </span>
                  )}
                  {m.roomTempC > 0 && (
                    <span className="mc-temp-item">
                      Sala <span style={{ color: m.roomTempC > 35 ? 'var(--yellow)' : 'var(--text)' }}>
                        {Math.round(m.roomTempC)}°C
                      </span>
                    </span>
                  )}
                </div>
              </div>

              {!confirmCmd ? (
                <div className="mc-actions">
                  <button className="btn btn-success"
                    disabled={loading || status === 'online'}
                    onClick={async () => {
                      setLoading(true)
                      try { await onWol(machine.id) }
                      catch (err) { alert(err.message) }
                      finally { setLoading(false) }
                    }}>
                    Ligar
                  </button>
                  <button className="btn btn-warn"
                    disabled={loading || status !== 'online'}
                    onClick={() => handleCommand('reboot')}>
                    Reiniciar
                  </button>
                  <button className="btn btn-danger"
                    disabled={loading || status !== 'online'}
                    onClick={() => handleCommand('shutdown')}>
                    Desligar
                  </button>
                  <button className="btn btn-uninstall"
                    disabled={loading || status !== 'online'}
                    onClick={() => handleCommand('uninstall')}>
                    Desinstalar
                  </button>
                </div>
              ) : (
                <div className="confirm-box">
                  <p className="confirm-warn">
                    {confirmCmd === 'uninstall'
                      ? <>Remove o agente permanentemente. Digite <strong>{confirmId}</strong>:</>
                      : <>Máquina CRÍTICA. Digite <strong>{confirmId}</strong> para confirmar:</>
                    }
                  </p>
                  <input className="confirm-input" autoFocus
                    value={confirmText} onChange={e => setConfirmText(e.target.value)}
                    placeholder={confirmId}
                  />
                  <div className="confirm-actions">
                    <button
                      className={`btn ${confirmCmd === 'uninstall' ? 'btn-uninstall' : 'btn-danger'}`}
                      disabled={confirmText !== confirmId || loading}
                      onClick={() => execCommand(confirmCmd, confirmId)}
                    >Confirmar</button>
                    <button className="btn btn-secondary" onClick={() => setConfirmCmd(null)}>
                      Cancelar
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {activeTab === 'events' && (
            <EventsTab
              machineId={machine.id}
              onRead={() => setEventsUnread(0)}
            />
          )}
          {activeTab === 'insights' && (
            <InsightsTab
              machineId={machine.id}
              onRead={() => setInsightsUnread(0)}
            />
          )}
          {activeTab === 'dr' && (
            <div style={{ padding: '10px 0' }}>
              <div style={{ marginBottom: 6, fontSize: '0.82em', color: '#aaa' }}>
                <strong>Status:</strong>{' '}
                <span style={{ color: DR_BADGE[machine.dr_setup]?.color || '#888' }}>
                  {machine.dr_setup || 'not_installed'}
                </span>
                {machine.dr_version && (
                  <span style={{ marginLeft: 8, color: '#555', fontSize: '0.9em' }}>
                    Veeam {machine.dr_version}
                  </span>
                )}
              </div>
              {machine.dr_last_ok && (
                <div style={{ marginBottom: 6, fontSize: '0.82em', color: '#aaa' }}>
                  <strong>Último backup OK:</strong>{' '}
                  {new Date(machine.dr_last_ok).toLocaleString('pt-BR')}
                  {machine.dr_storage_gb && (
                    <span style={{ marginLeft: 8, color: '#6ee7b7' }}>
                      {machine.dr_storage_gb.toFixed(1)} GB
                    </span>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                {(!machine.dr_setup || machine.dr_setup === 'not_installed') && (
                  <button onClick={handleDRSetup} disabled={drLoading}
                    style={{ background: '#6366f115', color: '#818cf8', border: '1px solid #6366f133', padding: '4px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '0.8em' }}>
                    {drLoading ? '⏳ Aguarde...' : '⚙️ Configurar DR'}
                  </button>
                )}
                {machine.dr_setup === 'configured' && (
                  <button onClick={handleBackupNow} disabled={drLoading}
                    style={{ background: '#16a34a15', color: '#22c55e', border: '1px solid #16a34a33', padding: '4px 14px', borderRadius: 6, cursor: 'pointer', fontSize: '0.8em' }}>
                    {drLoading ? '⏳...' : '▶ Forçar Backup'}
                  </button>
                )}
              </div>
              {drMsg && (
                <div style={{ marginTop: 8, fontSize: '0.78em', color: '#f59e0b' }}>{drMsg}</div>
              )}
            </div>
          )}
          {activeTab === 'acesso-remoto' && (
            <div style={{ padding: '10px 0' }}>
              <div style={{ marginBottom: 10, fontSize: '0.82em', color: '#aaa' }}>
                ✍️ Shadow: só visualização, sem aviso na máquina. 🖥 Normal: controle total, com aviso visível pro usuário.
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button className="btn btn-secondary"
                  disabled={liveLoading || status !== 'online'}
                  onClick={() => handleStartLiveSession('shadow')}>
                  ✍️ Shadow
                </button>
                <button className="btn btn-secondary"
                  disabled={liveLoading || status !== 'online'}
                  onClick={() => handleStartLiveSession('normal')}>
                  🖥 Normal
                </button>
              </div>
              {liveError && <div className="test-result err" style={{ marginTop: 8 }}>{liveError}</div>}
            </div>
          )}
        </div>
      )}
    </div>

    {/* ── Context menu (botão direito) ── */}
    {contextMenu && (
      <div ref={menuRef} className="context-menu"
        style={{ top: contextMenu.y, left: contextMenu.x }}
        onClick={e => e.stopPropagation()}>
        <div className="ctx-header">{machine.displayName || machine.id}</div>
        <div className="ctx-section">Mover para grupo:</div>
        {groupsList.map(g => (
          <button key={g.name}
            className={`ctx-item ${machine.location === g.name ? 'ctx-active' : ''}`}
            onClick={() => { runMenuAction(() => onMoveToGroup(machine.id, g.name)); setContextMenu(null) }}>
            {machine.location === g.name && '✓ '}{g.name}
          </button>
        ))}
        <button className="ctx-item" onClick={startRename}>
          ✎ Renomear máquina
        </button>
        <button className="ctx-item ctx-remove"
          onClick={() => {
            if (window.confirm(`Excluir "${machine.displayName || machine.id}" do sistema?\n\nEsta ação remove a máquina permanentemente.`)) {
              runMenuAction(() => onDeleteMachine?.(machine.id))
              setContextMenu(null)
            }
          }}>
          ✕ Excluir máquina
        </button>
      </div>
    )}
    </>
  )
}

function MetricBar({ label, pct }) {
  const color = pct > 60 ? '#ef4444' : pct > 30 ? '#f59e0b' : '#48bb78'
  return (
    <div className="mc-bar-row">
      <span className="mc-bar-label">{label}</span>
      <div className="mc-bar-bg">
        <div className="mc-bar-fill" style={{ width: `${Math.min(100, pct)}%`, background: color }} />
      </div>
      <span className="mc-bar-val">{Math.round(pct)}%</span>
    </div>
  )
}
