import { useState, useEffect, useRef, useLayoutEffect, useMemo } from 'react'
import pkg from '../package.json'
import { useMachines } from './hooks/useMachines'
import { getLatestVersion } from './versionCompare'
import { LocationGroup } from './components/LocationGroup'
import { SplitView } from './components/SplitView'
import { UpdatePanel } from './components/UpdatePanel'
import { OfflineToast }                from './components/OfflineToast'
import { UpdateToast }                from './components/UpdateToast'
import { AlertsPanel, useAlertsCount } from './components/AlertsPanel'
import { RhModule } from './components/RhModule'
import { AlohaModule } from './components/AlohaModule'
import { DRModule } from './components/DRModule'
import { ReportModule } from './components/ReportModule'
import { WatchlistModule } from './components/WatchlistModule'
import { PontoRemotoModule } from './components/PontoRemotoModule'
import { IpBlockModule } from './components/IpBlockModule'
import { InstallCommandsModal } from './components/InstallCommandsModal'
import { api, setServerUrl, getServerUrl, setInternalApiKey, setAdminSecret } from './api'

function fmtAge(min) {
  if (min == null) return 'Nunca sincronizado'
  if (min < 60) return `${Math.round(min)}min atrás`
  return `${Math.floor(min / 60)}h${Math.round(min % 60).toString().padStart(2, '0')}min atrás`
}

function IntSyncPill({ label, ok, ageMinutes, syncing }) {
  const color = syncing ? '#ED8936' : (ok ? 'var(--green)' : (ageMinutes == null ? '#718096' : '#e53e3e'))
  const tooltip = syncing ? 'Sincronizando... (pode levar até 16 min)' : `Último sync: ${fmtAge(ageMinutes)}`
  return (
    <div className="conn-status" title={tooltip} style={{ color, gap: 4 }}>
      <span className="conn-dot" style={{ width: 6, height: 6, background: color, flexShrink: 0 }} />
      {label}
    </div>
  )
}

export default function App() {
  const [serverUrl, setServerUrlState] = useState('https://dt-manager.brazilsouth.cloudapp.azure.com')
  const [internalApiKey, setInternalApiKeyState] = useState('')
  const [adminSecret, setAdminSecretState] = useState('')
  const [showSettings, setShowSettings] = useState(false)
  const [showUpdate,   setShowUpdate]   = useState(false)
  const [search, setSearch] = useState('')
  const [filterStatus, setFilterStatus] = useState('all')
  const [configLoaded, setConfigLoaded] = useState(false)
  const [autoWakeEnabled, setAutoWakeEnabled] = useState(false)
  const [autoWakeLoading, setAutoWakeLoading] = useState(false)
  const [offlineAlertsEnabled, setOfflineAlertsEnabled] = useState(true)
  const [offlineAlertsLoading, setOfflineAlertsLoading] = useState(false)
  const [generating,      setGenerating]      = useState(false)
  const [generateMsg,     setGenerateMsg]     = useState(null)
  const [updateStatus,    setUpdateStatus]    = useState(null) // null | 'checking' | 'downloading' | 'up-to-date' | 'error'
  const [downloadPct,     setDownloadPct]     = useState(0)

  // Release automático do agent (build + publish + broadcast pra frota) --
  // botão separado do "Verificar update" (self-update do proprio Dashboard,
  // rotina) de proposito: essa acao e rara e afeta ~130 maquinas de loja,
  // nao deve disparar sozinha junto de um clique habitual.
  const [releaseAutoStatus, setReleaseAutoStatus] = useState(null) // null | 'running' | 'done' | 'error'
  const [releaseAutoLog,    setReleaseAutoLog]    = useState('')

  const {
    machines, groupMap, groupsList,
    connected, wsConnected, lastUpdate, alerts,
    lastOffline,
    sendCommand, wolMachine, moveMachineToGroup, renameMachine, deleteMachine,
    createGroup, renameGroup, deleteGroup,
    refresh, insightVersion,
  } = useMachines()

  const [offlineToast,    setOfflineToast]    = useState(null)
  const [showAlertsPanel, setShowAlertsPanel] = useState(false)
  const [showRh,    setShowRh]    = useState(false)
  const [showAloha, setShowAloha] = useState(false)
  const [showDR,         setShowDR]         = useState(false)
  const [showRelatorio,  setShowRelatorio]  = useState(false)
  const [showWatchlist,  setShowWatchlist]  = useState(false)
  const [showPontoRemoto, setShowPontoRemoto] = useState(false)
  const [showIpBlock, setShowIpBlock] = useState(false)
  const [showInstallCommands, setShowInstallCommands] = useState(false)
  const [biosState,    setBiosState]    = useState(null) // null | 'loading' | 'done' | 'error'
  const [biosSavePath, setBiosSavePath] = useState(null)
  const [newOfflineAlert, setNewOfflineAlert] = useState(null)
  const [alertsCount,     setAlertsCount]     = useAlertsCount()
  const [intStatus,       setIntStatus]       = useState(null)

  // Garante que a janela Electron é larga o suficiente para o topbar.
  // scrollWidth não funciona em flex com overflow:visible — usa getBoundingClientRect
  // no topbar-right, que retorna a posição real renderizada mesmo além da janela.
  const topbarRef = useRef(null)
  useLayoutEffect(() => {
    if (!window.electronAPI?.fitTopbar) return
    const checkFit = () => {
      const header = topbarRef.current
      if (!header) return
      const right = header.querySelector('.topbar-right')
      if (!right) return
      const rect = right.getBoundingClientRect()
      if (rect.right > window.innerWidth) {
        window.electronAPI.fitTopbar(Math.ceil(rect.right) + 8)
      }
    }
    checkFit()
    const right = topbarRef.current?.querySelector('.topbar-right')
    if (!right) return
    const obs = new ResizeObserver(checkFit)
    obs.observe(right)
    return () => obs.disconnect()
  }, [])

  useEffect(() => {
    const fetchInt = () => api.getIntegrationsStatus().then(setIntStatus).catch(() => {})
    fetchInt()
    const id = setInterval(fetchInt, 60000)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    if (!lastOffline) return
    setOfflineToast(lastOffline)
    setNewOfflineAlert(lastOffline)
    setAlertsCount(c => c + 1)
  }, [lastOffline])

  useEffect(() => {
    const cleanups = []
    if (window.electronAPI?.onUpdateNotAvailable) {
      cleanups.push(window.electronAPI.onUpdateNotAvailable(() => {
        setUpdateStatus('up-to-date')
        setTimeout(() => setUpdateStatus(null), 4000)
      }))
    }
    if (window.electronAPI?.onUpdateError) {
      cleanups.push(window.electronAPI.onUpdateError(() => {
        setUpdateStatus('error')
        setTimeout(() => setUpdateStatus(null), 4000)
      }))
    }
    if (window.electronAPI?.onUpdateAvailable) {
      cleanups.push(window.electronAPI.onUpdateAvailable(() => {
        setUpdateStatus('downloading')
        setDownloadPct(0)
      }))
    }
    if (window.electronAPI?.onDownloadProgress) {
      cleanups.push(window.electronAPI.onDownloadProgress(({ percent }) => {
        setDownloadPct(percent)
      }))
    }
    if (window.electronAPI?.onUpdateDownloaded) {
      cleanups.push(window.electronAPI.onUpdateDownloaded(() => {
        setUpdateStatus(null)
        setDownloadPct(0)
      }))
    }
    if (window.electronAPI?.onAgentReleaseAutoProgress) {
      cleanups.push(window.electronAPI.onAgentReleaseAutoProgress((text) => {
        setReleaseAutoLog(l => (l + text).slice(-4000))
      }))
    }
    return () => cleanups.forEach(fn => fn?.())
  }, [])

  async function handleCheckForUpdates() {
    if (!window.electronAPI?.checkForUpdates) return
    setUpdateStatus('checking')
    await window.electronAPI.checkForUpdates()
    // resultado chega via eventos: update-not-available, update-downloaded, ou update-error
  }

  async function handleReleaseAutoAgent() {
    if (!window.electronAPI?.runAgentReleaseAuto) return
    if (!window.confirm('Publicar a versao atual do agent e atualizar TODAS as maquinas online agora?')) return
    setReleaseAutoLog('')
    setReleaseAutoStatus('running')
    try {
      await window.electronAPI.runAgentReleaseAuto()
      setReleaseAutoStatus('done')
    } catch (err) {
      setReleaseAutoLog(l => `${l}\nERRO: ${err.message}`)
      setReleaseAutoStatus('error')
    }
  }

  const [newGroupName,      setNewGroupName]      = useState('')
  const [showNewGroupInput, setShowNewGroupInput] = useState(false)
  const [viewMode,          setViewMode]          = useState('split') // 'cards' | 'split'
  const [selectedGroup,     setSelectedGroup]     = useState(null)

  async function handleCreateGroup() {
    const name = newGroupName.trim()
    if (!name) return
    await createGroup(name)
    setNewGroupName('')
    setShowNewGroupInput(false)
  }

  // Carrega config salva (Electron) ou localStorage
  useEffect(() => {
    async function load() {
      let url = serverUrl
      let key = internalApiKey
      let admin = adminSecret
      try {
        if (window.electronAPI) {
          const cfg = await window.electronAPI.getConfig()
          if (cfg?.serverUrl)      url = cfg.serverUrl
          if (cfg?.internalApiKey) key = cfg.internalApiKey
          if (cfg?.adminSecret)    admin = cfg.adminSecret
        } else {
          const savedUrl = localStorage.getItem('serverUrl')
          const savedKey = localStorage.getItem('internalApiKey')
          const savedAdmin = localStorage.getItem('adminSecret')
          if (savedUrl) url = savedUrl
          if (savedKey) key = savedKey
          if (savedAdmin) admin = savedAdmin
        }
      } catch {}
      setServerUrlState(url)
      setServerUrl(url)
      setInternalApiKeyState(key)
      setInternalApiKey(key)
      setAdminSecretState(admin)
      setAdminSecret(admin)
      setConfigLoaded(true)
      try {
        const settings = await api.getSettings()
        setAutoWakeEnabled(settings.autoWake?.enabled === true)
        setOfflineAlertsEnabled(settings.alerts?.offlineEnabled !== false)
      } catch {}
    }
    load()
  }, [])

  // Salva URL do servidor e chave interna juntas — electronAPI.setConfig
  // SOBRESCREVE o arquivo inteiro (não mescla), então as duas sempre viajam
  // juntas pra uma nunca apagar a outra.
  async function saveServerUrl(url, key = internalApiKey, admin = adminSecret) {
    setServerUrlState(url)
    setServerUrl(url)
    setInternalApiKeyState(key)
    setInternalApiKey(key)
    setAdminSecretState(admin)
    setAdminSecret(admin)
    try {
      if (window.electronAPI) {
        await window.electronAPI.setConfig({ serverUrl: url, internalApiKey: key, adminSecret: admin })
      } else {
        localStorage.setItem('serverUrl', url)
        localStorage.setItem('internalApiKey', key)
        localStorage.setItem('adminSecret', admin)
      }
    } catch {}
    setShowSettings(false)
    refresh()
  }

  async function toggleOfflineAlerts() {
    setOfflineAlertsLoading(true)
    try {
      const newVal = !offlineAlertsEnabled
      await api.updateSettings({ alerts: { offlineEnabled: newVal } })
      setOfflineAlertsEnabled(newVal)
    } catch (err) {
      alert(`Erro ao alterar alertas offline: ${err.message}`)
    } finally {
      setOfflineAlertsLoading(false)
    }
  }

  async function toggleAutoWake() {
    setAutoWakeLoading(true)
    try {
      const newVal = !autoWakeEnabled
      await api.updateSettings({ autoWake: { enabled: newVal } })
      setAutoWakeEnabled(newVal)
    } catch (err) {
      alert(`Erro ao alterar Auto-Wake: ${err.message}`)
    } finally {
      setAutoWakeLoading(false)
    }
  }

  async function handleGenerate() {
    setGenerating(true)
    setGenerateMsg(null)
    try {
      const result = await api.generateInsights()
      const n = result?.generated ?? 0
      setGenerateMsg(n > 0 ? `${n} insight${n !== 1 ? 's' : ''} gerado${n !== 1 ? 's' : ''}` : 'Nenhum padrão novo')
      setTimeout(() => setGenerateMsg(null), 4000)
    } catch (err) {
      setGenerateMsg(`Erro: ${err.message}`)
      setTimeout(() => setGenerateMsg(null), 4000)
    } finally {
      setGenerating(false)
    }
  }

  function handleBiosReport() {
    if (biosState === 'loading') return
    if (biosState === 'done' && biosSavePath) {
      window.electronAPI?.showInFolder?.(biosSavePath)
      return
    }
    setBiosState('loading')
    setBiosSavePath(null)
    const url = `${getServerUrl()}/api/reports/bios/pdf`
    if (window.electronAPI?.downloadFile) {
      const unsub = window.electronAPI.onDownloadDone(({ state, filename, savePath }) => {
        if (!filename?.startsWith('relatorio-bios-')) return
        unsub()
        if (state === 'completed') {
          setBiosState('done')
          setBiosSavePath(savePath || null)
        } else {
          setBiosState('error')
        }
        setTimeout(() => { setBiosState(null); setBiosSavePath(null) }, 8000)
      })
      window.electronAPI.downloadFile(url)
      setTimeout(() => {
        unsub()
        setBiosState(prev => prev === 'loading' ? 'error' : prev)
        setTimeout(() => { setBiosState(null); setBiosSavePath(null) }, 4000)
      }, 30000)
    } else {
      const a = document.createElement('a')
      a.href = url
      a.download = `relatorio-bios-${new Date().toISOString().split('T')[0]}.pdf`
      a.click()
      setBiosState('done')
      setTimeout(() => { setBiosState(null); setBiosSavePath(null) }, 5000)
    }
  }

  // Versao de agente mais recente vista entre as maquinas ONLINE (achado do
  // code-reviewer: uma unica maquina offline com valor estranho/cacheado --
  // "lixo de update orfao" ja visto no projeto -- nao pode virar baseline da
  // frota inteira e pintar o resto de desatualizado por engano) -- usada
  // pelo card de cada maquina pra indicar visualmente quem esta
  // desatualizado (pedido do Andre, 11/11/2026: acompanhar rollout de
  // release do agente pela frota).
  const latestAgentVersion = useMemo(
    () => getLatestVersion(machines.filter(m => m.status === 'online').map(m => m.agentVersion)),
    [machines]
  )

  // Filtra maquinas por busca e status
  // Inclui grupos vazios (sem maquinas) para permitir preparar antes do piloto
  const filteredGroups = Object.entries(groupMap)
    .map(([loc, macs]) => {
      const filtered = macs.filter(m => {
        const matchSearch = !search ||
          (m.displayName || m.id).toLowerCase().includes(search.toLowerCase()) ||
          (m.ipInterno || '').includes(search)
        const matchStatus = filterStatus === 'all' || m.status === filterStatus
        return matchSearch && matchStatus
      })
      // Mantém grupos vazios registrados no servidor mesmo quando filtrando
      const isRegistered = groupsList.some(g => g.name === loc)
      return [loc, filtered, isRegistered]
    })
    .filter(([loc, macs, isRegistered]) => {
      if (search || filterStatus !== 'all') return macs.length > 0
      return macs.length > 0 || isRegistered // mostra grupos vazios so sem filtro
    })
    .sort(([a], [b]) => {
      // "Sem localidade" sempre por ultimo
      if (a === '') return 1
      if (b === '') return -1
      const idxA = groupsList.findIndex(g => g.name === a)
      const idxB = groupsList.findIndex(g => g.name === b)
      if (idxA >= 0 && idxB >= 0) return idxA - idxB
      return a.localeCompare(b)
    })
    .map(([loc, macs]) => [loc, macs])

  const totalOnline  = machines.filter(m => m.status === 'online').length
  const totalOffline = machines.filter(m => m.status === 'offline').length

  if (!configLoaded) return <div className="loading">Carregando...</div>

  return (
    <div className="app">
      {/* Topbar */}
      <header className="topbar" ref={topbarRef}>
        <div className="topbar-left">
          <span className="logo">Delirio Manager</span>
          <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 6, fontFamily: 'monospace', letterSpacing: '0.02em' }}>v{pkg.version}</span>
          <button
            className={`update-check-btn${updateStatus ? ` update-check-btn--${updateStatus}` : ''}`}
            onClick={handleCheckForUpdates}
            disabled={updateStatus === 'checking' || updateStatus === 'downloading'}
            title="Verificar atualização"
          >
            {updateStatus === 'checking'    ? '⟳ Verificando…'                        : null}
            {updateStatus === 'downloading' ? `⬇ Baixando… ${downloadPct}%`           : null}
            {updateStatus === 'up-to-date'  ? '✓ Atualizado'                          : null}
            {updateStatus === 'error'       ? '✕ Falha'                               : null}
            {!updateStatus                  ? '⬆ Verificar update'                    : null}
          </button>
          <div className={`conn-status ${connected ? 'connected' : 'disconnected'}`}>
            <span className="conn-dot" />
            {connected ? 'API OK' : 'Sem conexao'}
          </div>
          <div className="conn-status" style={{ color: wsConnected ? 'var(--green)' : 'var(--text-muted)' }}
               title={wsConnected ? 'Tempo real via WebSocket' : 'Atualizando a cada 30s'}>
            <span className="conn-dot" style={{ width: 6, height: 6, background: wsConnected ? 'var(--green)' : '#4b5563' }} />
            {wsConnected ? 'Tempo real' : '30s sync'}
          </div>
          {intStatus && <>
            <IntSyncPill label="Zamak"     ok={intStatus.zamak.ok}     ageMinutes={intStatus.zamak.ageMinutes} syncing={intStatus.zamak.syncing} />
            <IntSyncPill label="Freshdesk" ok={intStatus.freshdesk.ok} ageMinutes={intStatus.freshdesk.ageMinutes} />
          </>}
        </div>

        <div className="topbar-center">
          <div style={{ flex: 1 }} />
          <input
            className="search-input topbar-search"
            placeholder="Buscar maquina ou IP..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <select
            className="filter-select"
            value={filterStatus}
            onChange={e => setFilterStatus(e.target.value)}
          >
            <option value="all">Todas ({machines.length})</option>
            <option value="online">Online ({totalOnline})</option>
            <option value="offline">Offline ({totalOffline})</option>
          </select>
          <div style={{ flex: 1 }} />
        </div>

        <div className="topbar-right">
          <div className="stats">
            <span className="stat-chip online">{totalOnline} online</span>
            <span className="stat-chip offline">{totalOffline} offline</span>
          </div>

          <div className="pill-group">
            <button
              className={`pill-btn ${viewMode === 'cards' ? 'pill-btn-active' : ''}`}
              onClick={() => setViewMode('cards')}
              title="Visualização em cards"
            >⊞ Cards</button>
            <button
              className={`pill-btn ${viewMode === 'split' ? 'pill-btn-active' : ''}`}
              onClick={() => setViewMode('split')}
              title="Visualização em painel"
            >▤ Painel</button>
          </div>

          <button
            className="pill-solo"
            onClick={handleBiosReport}
            disabled={biosState === 'loading'}
            title={
              biosState === 'done' && biosSavePath
                ? `Clique para abrir: ${biosSavePath}`
                : 'Gerar PDF com máquinas aguardando configuração de BIOS'
            }
          >
            {biosState === 'loading' ? '⏳ Gerando…'
              : biosState === 'done'  ? '✅ Salvo — 📂 Mostrar'
              : biosState === 'error' ? '✕ Erro'
              : '📋 Rel. BIOS'}
          </button>

          <button
            className={`pill-solo ${offlineAlertsEnabled ? 'pill-solo-green' : ''}`}
            onClick={toggleOfflineAlerts}
            disabled={offlineAlertsLoading}
            title={offlineAlertsEnabled ? 'Alertas offline ativados — clique para desativar' : 'Alertas offline desativados — clique para ativar'}
          >
            {offlineAlertsLoading ? '...' : offlineAlertsEnabled ? '🔔 Alertas ON' : '🔕 Alertas'}
          </button>

          <button
            className={`pill-solo ${autoWakeEnabled ? 'pill-solo-green' : ''}`}
            onClick={toggleAutoWake}
            disabled={autoWakeLoading}
            title={autoWakeEnabled ? 'Auto-Wake ativado — clique para desativar' : 'Auto-Wake desativado — clique para ativar'}
          >
            {autoWakeLoading ? '...' : autoWakeEnabled ? '🔄 Auto-Wake ON' : '⏻ Auto-Wake'}
          </button>

          <div className="pill-group">
            <button className="pill-btn" onClick={() => setShowNewGroupInput(v => !v)} title="Criar novo grupo">
              + Grupo
            </button>
            <button className="pill-btn" onClick={refresh} title="Atualizar">
              ↻
            </button>
            <button className="pill-btn" onClick={() => setShowUpdate(true)} title="Publicar nova versao do agente (manual: escolher arquivo e versao)">
              ⬆
            </button>
            <button
              className="pill-btn"
              onClick={handleReleaseAutoAgent}
              disabled={releaseAutoStatus === 'running'}
              title="Release automatico do agent: builda, publica e atualiza todas as maquinas online -- sem escolher arquivo nem digitar versao"
            >
              {releaseAutoStatus === 'running' ? '⏳ Publicando...' : '🚀 Release Agent'}
            </button>
            <button
              className="pill-btn"
              onClick={handleGenerate}
              disabled={generating}
              title="Gerar insights de IA agora (analisa logs das máquinas)"
            >
              {generating ? '⏳...' : generateMsg ? `✨ ${generateMsg}` : '✨ Insights'}
            </button>
          </div>

          <div className="pill-group pill-group-modules">
            <button className="pill-btn" onClick={() => setShowDR(true)} title="Bare Metal Recovery — Módulo de backup Veeam">
              🔒 DR
            </button>
            <button className="pill-btn" onClick={() => setShowRelatorio(true)} title="Módulo Relatório — Score de risco por loja">
              📊 Rel.
            </button>
            <button className="pill-btn" onClick={() => setShowWatchlist(true)} title="Módulo Watchlist — Palavras-chave de acesso remoto">
              🔎 Watch
            </button>
            <button className="pill-btn" onClick={() => setShowPontoRemoto(true)} title="Módulo Ponto Remoto — Funcionários e espelho de ponto">
              🕐 Ponto
            </button>
            <button className="pill-btn" onClick={() => setShowIpBlock(true)} title="Módulo Bloqueio de IPs — firewall das lojas (pfSense)">
              🛡️ IPs
            </button>
          </div>

          <button
            className="pill-solo pill-solo-rh"
            onClick={() => setShowRh(true)}
            title="Módulo RH — Relógios e Funcionários"
          >
            👥 RH
          </button>

          <button
            className="pill-solo pill-solo-aloha"
            onClick={() => setShowAloha(true)}
            title="Módulo Aloha — Servidores BOH"
          >
            🍕 Aloha
          </button>

          <button
            className="bell-btn"
            onClick={() => { setShowAlertsPanel(v => !v); if (!showAlertsPanel) setAlertsCount(0) }}
            title="Alertas"
          >
            🔔
            {alertsCount > 0 && <span className="bell-badge">{alertsCount}</span>}
          </button>

          <button className="pill-solo" onClick={() => setShowSettings(true)} title="Configuracoes">
            ⚙ Config
          </button>
        </div>
      </header>

      {/* Input rapido para novo grupo */}
      {showNewGroupInput && (
        <div className="new-group-bar">
          <input
            className="new-group-input"
            placeholder="Nome do grupo (ex: Loja Tijuca)"
            value={newGroupName}
            onChange={e => setNewGroupName(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') handleCreateGroup(); if (e.key === 'Escape') setShowNewGroupInput(false) }}
            autoFocus
          />
          <button className="btn btn-primary" onClick={handleCreateGroup}>Criar</button>
          <button className="btn btn-secondary" onClick={() => setShowNewGroupInput(false)}>Cancelar</button>
        </div>
      )}

      {/* Banner de desconexao */}
      {!connected && (
        <div className="offline-banner">
          Sem conexao com o servidor. Tentando reconectar...
        </div>
      )}

      {/* Alertas recentes */}
      {alerts.length > 0 && (
        <div className="alerts-bar">
          {alerts.slice(0, 3).map((a, i) => (
            <div key={i} className={`alert-chip alert-${a.type}`}>
              {a.message}
            </div>
          ))}
        </div>
      )}

      {/* Conteudo principal */}
      {viewMode === 'cards' ? (
        <main className="main-content">
          {filteredGroups.length === 0 ? (
            <div className="empty-state">
              {machines.length === 0
                ? 'Nenhuma maquina registrada. Instale o agente nas maquinas para comecar.'
                : 'Nenhuma maquina encontrada com os filtros atuais.'}
            </div>
          ) : (
            filteredGroups.map(([loc, macs]) => (
              <LocationGroup
                key={loc || '__sem_grupo__'}
                name={loc || 'Sem localidade'}
                machines={macs}
                onCommand={sendCommand}
                onWol={wolMachine}
                onMoveToGroup={moveMachineToGroup}
                onDeleteMachine={deleteMachine}
                onRenameMachine={renameMachine}
                onRename={(old, novo) => renameGroup(old, novo)}
                onDelete={() => deleteGroup(loc)}
                groupsList={groupsList}
                isEmpty={macs.length === 0}
                latestAgentVersion={latestAgentVersion}
              />
            ))
          )}
        </main>
      ) : (
        <SplitView
          filteredGroups={filteredGroups}
          allGroups={
            Object.entries(groupMap)
              .map(([loc, macs]) => [loc, macs, groupsList.some(g => g.name === loc)])
              .filter(([loc, macs, isReg]) => macs.length > 0 || isReg)
              .sort(([a], [b]) => {
                if (a === '') return 1
                if (b === '') return -1
                const iA = groupsList.findIndex(g => g.name === a)
                const iB = groupsList.findIndex(g => g.name === b)
                if (iA >= 0 && iB >= 0) return iA - iB
                return a.localeCompare(b)
              })
          }
          groupsList={groupsList}
          onCommand={sendCommand}
          onWol={wolMachine}
          onMoveToGroup={moveMachineToGroup}
          onDeleteMachine={deleteMachine}
          onRenameMachine={renameMachine}
          onRename={renameGroup}
          onDelete={deleteGroup}
          selectedGroup={selectedGroup}
          onSelectGroup={setSelectedGroup}
          search={search}
        />
      )}

      {/* Rodape */}
      <footer className="statusbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span>{machines.length} maquinas | {groupsList.length} localidades</span>
          {/* No rodapé porque a barra de cima já passa da largura de um monitor comum */}
          <button className="btn btn-secondary" onClick={() => setShowInstallCommands(true)} title="Comandos para instalar o agente e o Delirio Manager em outro PC">
            📋 Comandos de instalação
          </button>
        </div>
        {lastUpdate && (
          <span>Atualizado: {lastUpdate.toLocaleTimeString('pt-BR')}</span>
        )}
        <span>{serverUrl}</span>
      </footer>

      {/* Modal de atualizacao de agentes */}
      {showUpdate && <UpdatePanel onClose={() => setShowUpdate(false)} />}

      {/* Modal do release automatico do agent -- streaming do stdout/stderr
          do release-auto.ps1 (main.js: agent-release-auto:run) */}
      {releaseAutoStatus && (
        <div
          className="modal-overlay"
          onClick={() => { if (releaseAutoStatus !== 'running') setReleaseAutoStatus(null) }}
        >
          <div className="modal" style={{ width: 520 }} onClick={e => e.stopPropagation()}>
            <h2 className="modal-title">🚀 Release Automático do Agent</h2>
            <pre style={{
              background: 'var(--bg-3)',
              color: 'var(--text)',
              padding: 10,
              borderRadius: 'var(--radius)',
              maxHeight: 300,
              overflowY: 'auto',
              fontSize: 11,
              whiteSpace: 'pre-wrap',
            }}>
              {releaseAutoLog || 'Iniciando...'}
            </pre>
            {releaseAutoStatus === 'done'  && <div className="test-result ok"  style={{ marginTop: 10 }}>Release concluído — máquinas online já estão atualizando.</div>}
            {releaseAutoStatus === 'error' && <div className="test-result err" style={{ marginTop: 10 }}>Falhou — ver log acima.</div>}
            <div className="modal-actions" style={{ marginTop: 16 }}>
              <button className="btn btn-secondary" disabled={releaseAutoStatus === 'running'} onClick={() => setReleaseAutoStatus(null)}>
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de configuracoes */}
      {showSettings && (
        <SettingsModal
          currentUrl={serverUrl}
          currentInternalKey={internalApiKey}
          currentAdminSecret={adminSecret}
          onSave={saveServerUrl}
          onClose={() => setShowSettings(false)}
        />
      )}

      <OfflineToast toast={offlineToast} onDismiss={() => setOfflineToast(null)} />
      {showAlertsPanel && (
        <AlertsPanel
          newOfflineAlert={newOfflineAlert}
          onClose={() => setShowAlertsPanel(false)}
        />
      )}
      {showRh    && <RhModule    onClose={() => setShowRh(false)} />}
      {showAloha && <AlohaModule onClose={() => setShowAloha(false)} machines={machines} />}
      {showDR && <DRModule onClose={() => setShowDR(false)} />}
      {showRelatorio && <ReportModule onClose={() => setShowRelatorio(false)} />}
      {showWatchlist && <WatchlistModule onClose={() => setShowWatchlist(false)} />}
      {showPontoRemoto && <PontoRemotoModule onClose={() => setShowPontoRemoto(false)} />}
      {showIpBlock && <IpBlockModule onClose={() => setShowIpBlock(false)} />}
      {showInstallCommands && <InstallCommandsModal onClose={() => setShowInstallCommands(false)} />}
      <UpdateToast />
    </div>
  )
}

function SettingsModal({ currentUrl, currentInternalKey, currentAdminSecret, onSave, onClose }) {
  const [url, setUrl] = useState(currentUrl)
  const [internalKey, setInternalKey] = useState(currentInternalKey || '')
  const [adminSecretInput, setAdminSecretInput] = useState(currentAdminSecret || '')
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)

  // Insights config
  const [aiEnabled,    setAiEnabled]    = useState(false)
  const [aiHasKey,     setAiHasKey]     = useState(false)
  const [aiKey,        setAiKey]        = useState('')
  const [savingAi,     setSavingAi]     = useState(false)
  const [aiMsg,        setAiMsg]        = useState(null)

  useEffect(() => {
    api.getSettings().then(s => {
      setAiEnabled(s.insights?.enabled === true)
      setAiHasKey(s.insights?.hasApiKey === true)
    }).catch(() => {})
  }, [])

  async function testConnection() {
    setTesting(true)
    setTestResult(null)
    try {
      setServerUrl(url)
      const h = await api.health()
      setTestResult({ ok: true, msg: `OK - v${h.version} - ${h.machines} maquinas` })
    } catch (err) {
      setTestResult({ ok: false, msg: err.message })
    } finally {
      setTesting(false)
    }
  }

  async function saveAiConfig() {
    setSavingAi(true)
    setAiMsg(null)
    try {
      const payload = { insights: { enabled: aiEnabled } }
      if (aiKey.trim()) payload.insights.claude_api_key = aiKey.trim()
      await api.updateSettings(payload)
      if (aiKey.trim()) setAiHasKey(true)
      setAiKey('')
      setAiMsg({ ok: true, text: 'Configuracao salva. Engine reiniciado.' })
    } catch (err) {
      setAiMsg({ ok: false, text: err.message })
    } finally {
      setSavingAi(false)
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <h2 className="modal-title">Configuracoes</h2>

        <label className="form-label">URL do servidor</label>
        <input
          className="form-input"
          value={url}
          onChange={e => setUrl(e.target.value)}
          placeholder="https://dt-manager.brazilsouth.cloudapp.azure.com"
        />

        <label className="form-label" style={{ marginTop: 10 }}>
          Chave interna (protege Relatório/Insights sob demanda)
        </label>
        <input
          className="form-input"
          type="password"
          value={internalKey}
          onChange={e => setInternalKey(e.target.value)}
          placeholder="deixe em branco se o servidor não exigir"
          autoComplete="new-password"
        />

        <label className="form-label" style={{ marginTop: 10 }}>
          Admin secret (protege comandos, máquinas, configurações, Watchlist e Acesso Remoto)
        </label>
        <input
          className="form-input"
          type="password"
          value={adminSecretInput}
          onChange={e => setAdminSecretInput(e.target.value)}
          placeholder="X-Admin-Secret configurado no servidor"
          autoComplete="new-password"
        />

        {testResult && (
          <div className={`test-result ${testResult.ok ? 'ok' : 'err'}`}>
            {testResult.msg}
          </div>
        )}

        <div className="modal-actions">
          <button className="btn btn-secondary" onClick={testConnection} disabled={testing}>
            {testing ? 'Testando...' : 'Testar conexao'}
          </button>
          <button className="btn btn-primary" onClick={() => onSave(url, internalKey, adminSecretInput)}>
            Salvar
          </button>
          <button className="btn btn-secondary" onClick={onClose}>
            Cancelar
          </button>
        </div>

        <div style={{ borderTop: '1px solid var(--border)', margin: '16px 0' }} />

        <h3 style={{ fontSize: 13, fontWeight: 600, marginBottom: 12, color: 'var(--text)' }}>
          ✨ Insights de IA (Claude)
        </h3>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={aiEnabled}
              onChange={e => setAiEnabled(e.target.checked)}
              style={{ accentColor: 'var(--purple)', width: 15, height: 15 }}
            />
            <span className="form-label" style={{ margin: 0 }}>Analise automatica de logs (a cada 6h)</span>
          </label>
        </div>

        <label className="form-label">
          Chave Claude API
          {aiHasKey && !aiKey && (
            <span style={{ marginLeft: 8, color: 'var(--green)', fontSize: 11 }}>● Configurada</span>
          )}
          {!aiHasKey && (
            <span style={{ marginLeft: 8, color: 'var(--red)', fontSize: 11 }}>● Nao configurada</span>
          )}
        </label>
        <input
          className="form-input"
          type="password"
          value={aiKey}
          onChange={e => setAiKey(e.target.value)}
          placeholder={aiHasKey ? 'Digite nova chave para substituir...' : 'sk-ant-api03-...'}
          autoComplete="new-password"
        />
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
          Obtenha em console.anthropic.com — o modelo usado e claude-haiku-4-5 (barato).
        </div>

        {aiMsg && (
          <div className={`test-result ${aiMsg.ok ? 'ok' : 'err'}`} style={{ marginTop: 10 }}>
            {aiMsg.text}
          </div>
        )}

        <div className="modal-actions" style={{ marginTop: 12 }}>
          <button className="btn btn-primary" onClick={saveAiConfig} disabled={savingAi}>
            {savingAi ? 'Salvando...' : 'Salvar config de IA'}
          </button>
        </div>
      </div>
    </div>
  )
}
