import { useState, useEffect } from 'react'
import { api } from '../api'
import { ClockStatusGrid } from './ClockStatusGrid'
import { EmployeeTable } from './EmployeeTable'

const OP_LABELS = {
  offboard:    '🗑 Remoção LGPD',
  enroll:      '✅ Cadastro',
  update_card: '💳 Cartão NFC',
}

function formatDateTime(ts) {
  if (!ts) return '—'
  try {
    return new Date(ts).toLocaleString('pt-BR')
  } catch {
    return ts
  }
}

function AuditLog() {
  const [rows, setRows]         = useState([])
  const [loading, setLoading]   = useState(true)
  const [error, setError]       = useState(null)
  const [lgpdPath, setLgpdPath] = useState(null)

  async function fetchData() {
    setLoading(true)
    setError(null)
    try {
      const [offboard, ops, lgpdInfo] = await Promise.all([
        api.rh.getOffboardLog(50),
        api.rh.getOperationLog(100),
        api.rh.getLgpdInfo().catch(() => null),
      ])
      if (lgpdInfo?.explorerPath) setLgpdPath(lgpdInfo.explorerPath)
      const offboardRows = (offboard || []).map(e => ({ ...e, operation: 'offboard' }))
      const opRows       = (ops || [])
      const merged = [...offboardRows, ...opRows].sort((a, b) => {
        const ta = a.timestamp ? new Date(a.timestamp).getTime() : 0
        const tb = b.timestamp ? new Date(b.timestamp).getTime() : 0
        return tb - ta
      })
      setRows(merged)
    } catch (err) {
      setError(err.message || 'Erro ao carregar auditoria.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { fetchData() }, [])

  const s = {
    header: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: '14px',
      flexWrap: 'wrap',
      gap: '8px',
    },
    title: {
      fontSize: '14px',
      fontWeight: 700,
      color: 'var(--text, #e2e8f0)',
      margin: 0,
    },
    count: {
      fontSize: '13px',
      color: 'var(--text-muted, #94a3b8)',
    },
    refreshBtn: {
      padding: '5px 14px',
      background: 'var(--accent, #3b82f6)',
      color: '#fff',
      border: 'none',
      borderRadius: '6px',
      fontSize: '13px',
      fontWeight: 600,
      cursor: 'pointer',
      opacity: loading ? 0.6 : 1,
    },
    errorBanner: {
      background: 'rgba(248,113,113,0.12)',
      border: '1px solid var(--red, #f87171)',
      borderRadius: '8px',
      padding: '10px 14px',
      marginBottom: '14px',
      fontSize: '13px',
      color: 'var(--red, #f87171)',
    },
    empty: {
      padding: '32px',
      textAlign: 'center',
      color: 'var(--text-muted, #94a3b8)',
      fontSize: '14px',
    },
    tableWrap: {
      overflowX: 'auto',
    },
    table: {
      width: '100%',
      borderCollapse: 'collapse',
      fontSize: '13px',
    },
    th: {
      textAlign: 'left',
      padding: '8px 12px',
      background: 'var(--card-bg, #1e2530)',
      color: 'var(--text-muted, #94a3b8)',
      fontWeight: 600,
      fontSize: '12px',
      borderBottom: '1px solid var(--border, #2d3748)',
      whiteSpace: 'nowrap',
    },
    td: {
      padding: '8px 12px',
      borderBottom: '1px solid var(--border, #2d3748)',
      color: 'var(--text, #e2e8f0)',
      verticalAlign: 'middle',
    },
    tdMuted: {
      padding: '8px 12px',
      borderBottom: '1px solid var(--border, #2d3748)',
      color: 'var(--text-muted, #94a3b8)',
      fontSize: '12px',
      fontFamily: 'monospace',
      verticalAlign: 'middle',
    },
    resultOk: {
      color: 'var(--green, #4ade80)',
      fontWeight: 600,
    },
    resultFail: {
      color: 'var(--red, #f87171)',
      fontWeight: 600,
    },
  }

  function ResultCell({ row }) {
    if (row.success) {
      const count = row.ok_count ?? row.removed ?? null
      return (
        <span style={s.resultOk}>
          ✅{count != null ? ` ${count}` : ''}
        </span>
      )
    }
    return <span style={s.resultFail}>❌</span>
  }

  return (
    <div>
      <div style={s.header}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <h4 style={s.title}>Log de Auditoria LGPD</h4>
          {!loading && !error && (
            <span style={s.count}>{rows.length} registro{rows.length !== 1 ? 's' : ''}</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          {lgpdPath && (
            <button
              style={{ ...s.refreshBtn, background: '#334155' }}
              onClick={() => window.electronAPI?.openPath(lgpdPath)}
              title={lgpdPath}
            >
              📁 Abrir pasta LGPD
            </button>
          )}
          <button
            style={s.refreshBtn}
            onClick={fetchData}
            disabled={loading}
          >
            {loading ? 'Carregando…' : 'Atualizar'}
          </button>
        </div>
      </div>

      {error && (
        <div style={s.errorBanner}>⚠️ {error}</div>
      )}

      {!loading && !error && rows.length === 0 && (
        <div style={s.empty}>Nenhuma operação registrada ainda.</div>
      )}

      {!error && rows.length > 0 && (
        <div style={s.tableWrap}>
          <table style={s.table}>
            <thead>
              <tr>
                <th style={s.th}>Data/Hora</th>
                <th style={s.th}>Operação</th>
                <th style={s.th}>Funcionário</th>
                <th style={s.th}>CPF</th>
                <th style={s.th}>Acionado por</th>
                <th style={s.th}>Resultado</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={row.id ?? i} style={{ background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                  <td style={s.tdMuted}>{formatDateTime(row.timestamp)}</td>
                  <td style={s.td}>{OP_LABELS[row.operation] ?? row.operation}</td>
                  <td style={s.td}>{row.employee_name || '—'}</td>
                  <td style={s.tdMuted}>{row.cpf || '—'}</td>
                  <td style={s.td}>{row.triggered_by || '—'}</td>
                  <td style={s.td}><ResultCell row={row} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// Backfill retroativo — atraso desde 06/2026, 6 meses fixos. Se precisar de outro
// período no futuro, ajustar aqui (não é a automação de acompanhamento diário).
const AFD_BACKFILL_MONTHS = [
  { year: 2026, month: 6 },
  { year: 2026, month: 7 },
  { year: 2026, month: 8 },
  { year: 2026, month: 9 },
  { year: 2026, month: 10 },
  { year: 2026, month: 11 },
]
const MONTH_LABELS = ['', 'Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez']

const AFD_STATUS_LABEL = {
  pending: '⏳ Aguardando',
  running: '🔄 Extraindo…',
  done:    '✅ Concluído',
  empty:   '⚠️ Sem dados',
  failed:  '❌ Falhou',
  skipped: '⏭️ Fora da automação',
  not_run: '⬜ Não incluído neste disparo',
}

export function AfdBackfill() {
  const [job, setJob]         = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState(null)
  const [starting, setStarting] = useState(false)
  const [resetting, setResetting] = useState(false)

  async function pollOnce() {
    try {
      const result = await api.rh.getAfdBackfillStatus()
      if (result && result.status !== 'none') setJob(result)
      else setJob(null)
      setError(null)
    } catch (err) {
      setError(err.message || 'Erro ao consultar status do backfill.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    pollOnce()
    const interval = setInterval(() => {
      if (job?.status === 'running') pollOnce()
    }, 4000)
    return () => clearInterval(interval)
  }, [job?.status])

  async function handleStart() {
    setStarting(true)
    setError(null)
    try {
      await api.rh.startAfdBackfill(AFD_BACKFILL_MONTHS)
      await pollOnce()
    } catch (err) {
      setError(err.message || 'Erro ao iniciar backfill.')
    } finally {
      setStarting(false)
    }
  }

  async function handleReset() {
    if (!window.confirm('Apaga o histórico desta extração retroativa (Jun–Nov/2026) da tela. Os arquivos já baixados continuam no disco. Confirma?')) return
    setResetting(true)
    setError(null)
    try {
      await api.rh.resetAfdBackfill()
      await pollOnce()
    } catch (err) {
      setError(err.message || 'Erro ao resetar histórico.')
    } finally {
      setResetting(false)
    }
  }

  const items = job?.items || []
  const doneCount    = items.filter(i => i.status === 'done').length
  const failedCount  = items.filter(i => i.status === 'failed').length
  const isRunning    = job?.status === 'running'

  const s = {
    header: {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      marginBottom: '14px', flexWrap: 'wrap', gap: '8px',
    },
    title: { fontSize: '14px', fontWeight: 700, color: 'var(--text, #e2e8f0)', margin: 0 },
    desc: { fontSize: '12px', color: 'var(--text-muted, #94a3b8)', marginTop: '4px' },
    startBtn: {
      padding: '6px 16px', background: 'var(--accent, #3b82f6)', color: '#fff',
      border: 'none', borderRadius: '6px', fontSize: '13px', fontWeight: 600,
      cursor: isRunning || starting ? 'not-allowed' : 'pointer',
      opacity: isRunning || starting ? 0.6 : 1,
    },
    resetBtn: {
      padding: '6px 16px', background: 'transparent', color: 'var(--red, #f87171)',
      border: '1px solid var(--red, #f87171)', borderRadius: '6px', fontSize: '13px', fontWeight: 600,
      cursor: isRunning || resetting ? 'not-allowed' : 'pointer',
      opacity: isRunning || resetting ? 0.6 : 1,
    },
    headerBtns: { display: 'flex', gap: '8px' },
    errorBanner: {
      background: 'rgba(248,113,113,0.12)', border: '1px solid var(--red, #f87171)',
      borderRadius: '8px', padding: '10px 14px', marginBottom: '14px',
      fontSize: '13px', color: 'var(--red, #f87171)',
    },
    summary: { fontSize: '13px', color: 'var(--text-muted, #94a3b8)', marginBottom: '12px' },
    tableWrap: { overflowX: 'auto' },
    table: { width: '100%', borderCollapse: 'collapse', fontSize: '13px' },
    th: {
      textAlign: 'left', padding: '8px 12px', background: 'var(--card-bg, #1e2530)',
      color: 'var(--text-muted, #94a3b8)', fontWeight: 600, fontSize: '12px',
      borderBottom: '1px solid var(--border, #2d3748)', whiteSpace: 'nowrap',
    },
    td: {
      padding: '8px 12px', borderBottom: '1px solid var(--border, #2d3748)',
      color: 'var(--text, #e2e8f0)', verticalAlign: 'middle',
    },
    tdMuted: {
      padding: '8px 12px', borderBottom: '1px solid var(--border, #2d3748)',
      color: 'var(--text-muted, #94a3b8)', fontSize: '12px', verticalAlign: 'middle',
    },
    empty: { padding: '32px', textAlign: 'center', color: 'var(--text-muted, #94a3b8)', fontSize: '14px' },
  }

  return (
    <div>
      <div style={s.header}>
        <div>
          <h4 style={s.title}>Extração Retroativa de AFD (Jun–Nov/2026)</h4>
          <div style={s.desc}>
            Baixa o espelho de ponto (Eventos do Henry Hexa) de cada loja, mês a mês, e salva em
            pasta nova pra revisar antes de mover pra Processados.
          </div>
        </div>
        <div style={s.headerBtns}>
          {job && !isRunning && (
            <button style={s.resetBtn} onClick={handleReset} disabled={isRunning || resetting}>
              {resetting ? 'Resetando…' : 'Resetar histórico'}
            </button>
          )}
          <button style={s.startBtn} onClick={handleStart} disabled={isRunning || starting}>
            {isRunning ? 'Em andamento…' : starting ? 'Iniciando…' : 'Iniciar extração retroativa'}
          </button>
        </div>
      </div>

      {error && <div style={s.errorBanner}>⚠️ {error}</div>}

      {!loading && job && (
        <div style={s.summary}>
          {doneCount}/{items.length} concluído{items.length !== 1 ? 's' : ''}
          {failedCount > 0 ? ` · ${failedCount} com erro` : ''}
          {job.startedAt ? ` · iniciado em ${formatDateTime(job.startedAt)}` : ''}
        </div>
      )}

      {!loading && !job && (
        <div style={s.empty}>Nenhuma extração retroativa rodada ainda.</div>
      )}

      {!loading && items.length > 0 && (
        <div style={s.tableWrap}>
          <table style={s.table}>
            <thead>
              <tr>
                <th style={s.th}>Loja</th>
                <th style={s.th}>Mês</th>
                <th style={s.th}>Status</th>
                <th style={s.th}>Detalhe</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, i) => (
                <tr key={`${item.ip}-${item.year}-${item.month}`} style={{ background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                  <td style={s.td}>{item.store}</td>
                  <td style={s.td}>{MONTH_LABELS[item.month]}/{item.year}</td>
                  <td style={s.td}>{AFD_STATUS_LABEL[item.status] ?? item.status}</td>
                  <td style={s.tdMuted}>
                    {(item.status === 'failed' || item.status === 'empty') ? item.error : ''}
                    {(item.status === 'done' || item.status === 'empty') && item.filePath ? item.filePath.split('\\').pop() : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// Log de Leituras — acompanhamento diário de AFD (cron 02:00 no clock-proxy).
// Mostra a extração de um dia por vez, pra conferir manualmente se faltou
// alguma loja (status "skipped"/"failed"/"empty"). Não tem alerta automático
// de propósito (pedido do André 03/12/2026) — é uma checagem manual.
export function AfdDailyLog() {
  const [dates, setDates]         = useState([])
  const [selectedDate, setSelectedDate] = useState('')
  const [log, setLog]             = useState(null)
  const [notRun, setNotRun]       = useState(false)
  const [loading, setLoading]     = useState(true)
  const [error, setError]         = useState(null)
  const [running, setRunning]     = useState(false)
  const [manualDate, setManualDate] = useState('')
  // Forçar a releitura de só algumas lojas do dia exibido (ex: faltou 1-2
  // lojas) -- Set de IPs marcados na tabela, ver toggleStoreSelected.
  const [selectedIps, setSelectedIps] = useState(() => new Set())

  async function fetchDates() {
    try {
      const result = await api.rh.getAfdDailyLog()
      const list = result?.dates || []
      setDates(list)
      if (!selectedDate && list.length > 0) setSelectedDate(list[0])
      return list
    } catch (err) {
      setError(err.message || 'Erro ao listar datas.')
      return []
    }
  }

  async function fetchLog(date) {
    if (!date) { setLog(null); setNotRun(false); return }
    try {
      const result = await api.rh.getAfdDailyLog(date)
      setLog(result)
      setNotRun(false)
      setError(null)
    } catch (err) {
      setLog(null)
      setNotRun(true)
    }
  }

  useEffect(() => {
    setLoading(true)
    fetchDates().finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    if (selectedDate) fetchLog(selectedDate)
    setSelectedIps(new Set()) // seleção é por dia -- troca de dia, zera
  }, [selectedDate])

  // Enquanto a leitura do dia selecionado está rodando (finishedAt ainda
  // null), repolla pra acompanhar item por item sendo preenchido.
  useEffect(() => {
    if (!log || log.finishedAt) return
    const interval = setInterval(() => fetchLog(selectedDate), 3000)
    return () => clearInterval(interval)
  }, [log, selectedDate])

  async function handleRunManual() {
    setRunning(true)
    setError(null)
    try {
      const result = await api.rh.runAfdDaily(manualDate || undefined)
      await fetchDates()
      setSelectedDate(result.date)
    } catch (err) {
      setError(err.message || 'Erro ao disparar leitura manual.')
    } finally {
      setRunning(false)
    }
  }

  // Força a releitura só das lojas marcadas (checkbox) pro dia atualmente
  // exibido -- não re-roda o dia inteiro, só completa o que faltou.
  async function handleRunSelected() {
    if (selectedIps.size === 0 || !selectedDate) return
    setRunning(true)
    setError(null)
    try {
      await api.rh.runAfdDaily(selectedDate, [...selectedIps])
      setSelectedIps(new Set())
      await fetchLog(selectedDate)
    } catch (err) {
      setError(err.message || 'Erro ao disparar leitura das lojas selecionadas.')
    } finally {
      setRunning(false)
    }
  }

  function toggleStoreSelected(ip) {
    setSelectedIps((prev) => {
      const next = new Set(prev)
      next.has(ip) ? next.delete(ip) : next.add(ip)
      return next
    })
  }

  const items = log?.items || []
  const missing = items.filter(i => i.status === 'failed' || i.status === 'empty' || i.status === 'not_run')
  function selectMissing() {
    setSelectedIps(new Set(missing.map(i => i.ip)))
  }
  const isRunning = log && !log.finishedAt

  const s = {
    header: {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      marginBottom: '14px', flexWrap: 'wrap', gap: '8px',
    },
    title: { fontSize: '14px', fontWeight: 700, color: 'var(--text, #e2e8f0)', margin: 0 },
    desc: { fontSize: '12px', color: 'var(--text-muted, #94a3b8)', marginTop: '4px' },
    controls: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '14px' },
    select: {
      padding: '6px 10px', background: 'var(--card-bg, #1e2530)', color: 'var(--text, #e2e8f0)',
      border: '1px solid var(--border, #2d3748)', borderRadius: '6px', fontSize: '13px',
    },
    dateInput: {
      padding: '5px 10px', background: 'var(--card-bg, #1e2530)', color: 'var(--text, #e2e8f0)',
      border: '1px solid var(--border, #2d3748)', borderRadius: '6px', fontSize: '13px',
    },
    runBtn: {
      padding: '6px 16px', background: 'var(--accent, #3b82f6)', color: '#fff',
      border: 'none', borderRadius: '6px', fontSize: '13px', fontWeight: 600,
      cursor: running ? 'not-allowed' : 'pointer', opacity: running ? 0.6 : 1,
    },
    errorBanner: {
      background: 'rgba(248,113,113,0.12)', border: '1px solid var(--red, #f87171)',
      borderRadius: '8px', padding: '10px 14px', marginBottom: '14px',
      fontSize: '13px', color: 'var(--red, #f87171)',
    },
    missingBanner: {
      background: 'rgba(251,191,36,0.12)', border: '1px solid var(--yellow, #fbbf24)',
      borderRadius: '8px', padding: '10px 14px', marginBottom: '14px',
      fontSize: '13px', color: 'var(--yellow, #fbbf24)',
    },
    summary: { fontSize: '13px', color: 'var(--text-muted, #94a3b8)', marginBottom: '12px' },
    tableWrap: { overflowX: 'auto' },
    table: { width: '100%', borderCollapse: 'collapse', fontSize: '13px' },
    th: {
      textAlign: 'left', padding: '8px 12px', background: 'var(--card-bg, #1e2530)',
      color: 'var(--text-muted, #94a3b8)', fontWeight: 600, fontSize: '12px',
      borderBottom: '1px solid var(--border, #2d3748)', whiteSpace: 'nowrap',
    },
    td: {
      padding: '8px 12px', borderBottom: '1px solid var(--border, #2d3748)',
      color: 'var(--text, #e2e8f0)', verticalAlign: 'middle',
    },
    tdMuted: {
      padding: '8px 12px', borderBottom: '1px solid var(--border, #2d3748)',
      color: 'var(--text-muted, #94a3b8)', fontSize: '12px', verticalAlign: 'middle',
    },
    empty: { padding: '32px', textAlign: 'center', color: 'var(--text-muted, #94a3b8)', fontSize: '14px' },
  }

  return (
    <div>
      <div style={s.header}>
        <div>
          <h4 style={s.title}>Log de Leituras (acompanhamento diário)</h4>
          <div style={s.desc}>
            Automação roda sozinha todo dia às 02:00 e baixa o dia anterior de cada loja
            (exceto Niterói Plaza). Filtre por dia pra conferir se faltou alguma leitura.
          </div>
        </div>
      </div>

      <div style={s.controls}>
        {dates.length > 0 && (
          <select style={s.select} value={selectedDate} onChange={e => setSelectedDate(e.target.value)}>
            {dates.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        )}
        <input
          type="date"
          style={s.dateInput}
          value={manualDate}
          onChange={e => setManualDate(e.target.value)}
        />
        <button style={s.runBtn} onClick={handleRunManual} disabled={running}>
          {running ? 'Disparando…' : 'Rodar leitura desse dia'}
        </button>
      </div>

      {error && <div style={s.errorBanner}>⚠️ {error}</div>}

      {!loading && notRun && (
        <div style={s.empty}>Nenhuma leitura registrada pra esse dia ainda.</div>
      )}

      {!loading && !notRun && !log && dates.length === 0 && (
        <div style={s.empty}>Nenhuma leitura diária rodou ainda.</div>
      )}

      {log && items.length > 0 && missing.length > 0 && (
        <div style={s.missingBanner}>
          ⚠️ Faltou leitura em {missing.length} loja{missing.length !== 1 ? 's' : ''} no dia {log.date}: {missing.map(m => m.store).join(', ')}
          {' '}
          <button
            style={{ ...s.runBtn, padding: '2px 10px', fontSize: '12px', marginLeft: '6px' }}
            onClick={selectMissing}
            disabled={running}
          >
            Selecionar faltantes
          </button>
        </div>
      )}

      {log && items.length > 0 && selectedIps.size > 0 && (
        <div style={{ ...s.controls, marginBottom: '10px' }}>
          <button style={s.runBtn} onClick={handleRunSelected} disabled={running}>
            {running ? 'Disparando…' : `🔁 Rodar ${selectedIps.size} loja${selectedIps.size !== 1 ? 's' : ''} selecionada${selectedIps.size !== 1 ? 's' : ''}`}
          </button>
          <button
            style={{ ...s.runBtn, background: 'transparent', border: '1px solid var(--border, #2d3748)', color: 'var(--text-muted, #94a3b8)' }}
            onClick={() => setSelectedIps(new Set())}
            disabled={running}
          >
            Limpar seleção
          </button>
        </div>
      )}

      {log && (
        <div style={s.summary}>
          {items.filter(i => i.status === 'done').length}/{items.filter(i => i.status !== 'skipped').length} concluída{items.length !== 1 ? 's' : ''}
          {isRunning ? ' · em andamento…' : ''}
          {log.startedAt ? ` · iniciado em ${formatDateTime(log.startedAt)}` : ''}
        </div>
      )}

      {log && items.length > 0 && (
        <div style={s.tableWrap}>
          <table style={s.table}>
            <thead>
              <tr>
                <th style={s.th}></th>
                <th style={s.th}>Loja</th>
                <th style={s.th}>Status</th>
                <th style={s.th}>Detalhe</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, i) => (
                <tr key={item.ip} style={{ background: i % 2 === 0 ? 'transparent' : 'rgba(255,255,255,0.02)' }}>
                  <td style={s.td}>
                    <input
                      type="checkbox"
                      aria-label={`Selecionar ${item.store}`}
                      checked={selectedIps.has(item.ip)}
                      onChange={() => toggleStoreSelected(item.ip)}
                      disabled={running || item.status === 'skipped'}
                    />
                  </td>
                  <td style={s.td}>{item.store}</td>
                  <td style={s.td}>{AFD_STATUS_LABEL[item.status] ?? item.status}</td>
                  <td style={s.tdMuted}>
                    {(item.status === 'failed' || item.status === 'empty' || item.status === 'skipped' || item.status === 'not_run') ? item.error : ''}
                    {(item.status === 'done' || item.status === 'empty') && item.filePath ? item.filePath.split('\\').pop() : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

const TABS = [
  { key: 'clocks',     label: 'Status dos Relógios' },
  { key: 'employees',  label: 'Funcionários' },
  { key: 'audit',      label: 'Auditoria LGPD' },
  { key: 'afd',        label: 'Extração AFD' },
  { key: 'afdLog',     label: 'Log de Leituras' },
]

export function RhModule({ onClose }) {
  const [activeTab, setActiveTab] = useState('clocks')

  const s = {
    overlay: {
      position: 'fixed',
      inset: 0,
      background: 'var(--bg, #0f1117)',
      zIndex: 1000,
      display: 'flex',
      flexDirection: 'column',
    },
    panel: {
      flex: 1,
      background: 'var(--bg, #0f1117)',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
    },
    header: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '14px 20px',
      borderBottom: '1px solid var(--border, #2d3748)',
      background: 'var(--card-bg, #1e2530)',
      flexShrink: 0,
      flexWrap: 'wrap',
      gap: '10px',
    },
    headerLeft: {
      display: 'flex',
      alignItems: 'center',
      gap: '20px',
      flexWrap: 'wrap',
    },
    title: {
      fontSize: '15px',
      fontWeight: 700,
      color: 'var(--text, #e2e8f0)',
      margin: 0,
      whiteSpace: 'nowrap',
    },
    tabs: {
      display: 'flex',
      gap: '4px',
    },
    tabBtn: (active) => ({
      padding: '6px 14px',
      background: active ? 'var(--accent, #3b82f6)' : 'transparent',
      color: active ? '#fff' : 'var(--text-muted, #94a3b8)',
      border: active ? 'none' : '1px solid var(--border, #2d3748)',
      borderRadius: '6px',
      fontSize: '13px',
      fontWeight: active ? 700 : 400,
      cursor: 'pointer',
      transition: 'all 0.15s',
      whiteSpace: 'nowrap',
    }),
    closeBtn: {
      padding: '6px 16px',
      background: 'transparent',
      color: 'var(--text-muted, #94a3b8)',
      border: '1px solid var(--border, #2d3748)',
      borderRadius: '6px',
      fontSize: '13px',
      fontWeight: 600,
      cursor: 'pointer',
      whiteSpace: 'nowrap',
      flexShrink: 0,
    },
    content: {
      overflowY: 'auto',
      flex: 1,
      padding: '20px',
    },
  }

  return (
    <div style={s.overlay}>
      <div style={s.panel}>
        <div style={s.header}>
          <div style={s.headerLeft}>
            <h2 style={s.title}>Módulo RH — Relógios Henry Hexa</h2>
            <div style={s.tabs}>
              {TABS.map(tab => (
                <button
                  key={tab.key}
                  style={s.tabBtn(activeTab === tab.key)}
                  onClick={() => setActiveTab(tab.key)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
          <button style={s.closeBtn} onClick={onClose}>Fechar</button>
        </div>

        <div style={s.content}>
          {activeTab === 'clocks'    && <ClockStatusGrid />}
          {activeTab === 'employees' && <EmployeeTable />}
          {activeTab === 'audit'     && <AuditLog />}
          {activeTab === 'afd'       && <AfdBackfill />}
          {activeTab === 'afdLog'    && <AfdDailyLog />}
        </div>
      </div>
    </div>
  )
}
