// api.js - Cliente HTTP para o servidor Delirio Manager

let serverUrl = 'https://dt-manager.brazilsouth.cloudapp.azure.com'
let internalApiKey = ''

export function setServerUrl(url) {
  serverUrl = url.replace(/\/$/, '')
}

export function getServerUrl() {
  return serverUrl
}

// Chave enviada em endpoints que disparam chamada paga à API da Anthropic
// (relatório/insights sob demanda) — protegidos por server/middleware/internalAuth.js.
export function setInternalApiKey(key) {
  internalApiKey = key || ''
}

export function getInternalApiKey() {
  return internalApiKey
}

// X-Admin-Secret — protege comandos, edição de máquinas, configurações,
// /api/watchlist e /api/live/* (acesso remoto).
let adminSecret = ''

export function setAdminSecret(secret) {
  adminSecret = secret || ''
}

export function getAdminSecret() {
  return adminSecret
}

// O texto do servidor ("X-Admin-Secret inválido...") não diz a quem usa o que fazer.
// Só troca a recusa do adminAuth: outros 401 (chave interna) mantêm o texto original.
function adminSecretMessage(status, serverError) {
  if (status !== 401 || !serverError?.startsWith('X-Admin-Secret')) return null
  return adminSecret
    ? 'Admin secret errado. Confira em ⚙ Config.'
    : 'Este PC não tem o admin secret. Digite em ⚙ Config e salve.'
}

async function request(method, path, body, { authed = false, admin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (authed && internalApiKey) headers['x-internal-key'] = internalApiKey
  if (admin && adminSecret) headers['X-Admin-Secret'] = adminSecret
  const res = await fetch(`${serverUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 202) {
    const json = await res.json().catch(() => ({}))
    return { _pending: true, ...json }
  }
  if (!res.ok) {
    const errData = await res.json().catch(() => ({ error: res.statusText }))
    const ex = new Error(adminSecretMessage(res.status, errData.error) || errData.error || `HTTP ${res.status}`)
    ex.detail = errData.detail || null
    throw ex
  }
  const text = await res.text()
  return text ? JSON.parse(text) : null
}

export const api = {
  // Machines
  getMachines: ()         => request('GET',  '/api/machines'),
  getMachine:  (id)       => request('GET',  `/api/machines/${id}`),
  getMetrics:  (id, h=24) => request('GET',  `/api/machines/${id}/metrics?hours=${h}`),
  getEvents:   (id)       => request('GET',  `/api/machines/${id}/events`, null, { admin: true }),
  updateMachine:  (id, data) => request('PUT',    `/api/machines/${id}`, data, { admin: true }),
  deleteMachine:  (id)       => request('DELETE', `/api/machines/${id}`, null, { admin: true }),

  // Wake-on-LAN: o servidor escolhe o relay (mesma rede do alvo)
  wakeMachine: (id) => request('POST', `/api/machines/${id}/wol`, null, { admin: true }),

  // Commands
  sendCommand: (id, type, params, confirm) =>
    request('POST', `/api/machines/${id}/commands`, { type, params, confirm }, { admin: true }),

  // Alerts
  getAlerts:    ()     => request('GET',    '/api/alerts'),
  createAlert:  (rule) => request('POST',   '/api/alerts', rule),
  deleteAlert:  (id)   => request('DELETE', `/api/alerts/${id}`),

  // Groups
  getGroups:     ()              => request('GET',    '/api/groups'),
  createGroup:   (name)          => request('POST',   '/api/groups', { name }),
  renameGroup:   (name, newName) => request('PUT',    `/api/groups/${encodeURIComponent(name)}`, { newName }),
  deleteGroup:   (name)          => request('DELETE', `/api/groups/${encodeURIComponent(name)}`),

  // Update — /broadcast e /machine/:id exigem X-Admin-Secret desde a correção
  // da RCE (endpoints publicavam/disparavam update em ~130 lojas sem nenhuma
  // autenticação, ver [[project_delirio_update_endpoints_sem_auth]]).
  getUpdateVersion:  ()     => request('GET',  '/api/update/version'),
  broadcastUpdate:   ()     => request('POST', '/api/update/broadcast', {}, { admin: true }),
  updateMachineNow:  (id)   => request('POST', `/api/update/machine/${id}`, {}, { admin: true }),

  // Win Events
  getWinEvents:      (id, scope = 'focused') => request('GET', `/api/machines/${id}/win-events?scope=${scope}`, null, { admin: true }),
  markWinEventsRead: (id)                    => request('PUT', `/api/machines/${id}/win-events/read`),

  // Insights
  getInsights:      (machineId) => request('GET', `/api/insights${machineId ? `?machine_id=${machineId}` : ''}`),
  markInsightRead:  (id)        => request('PUT', `/api/insights/${id}/read`),
  generateInsights: ()          => request('POST', '/api/insights/generate', null, { authed: true }),

  // Aloha BOH scan
  aloha: {
    scan:         (id) => request('POST', `/api/machines/${id}/commands`, { type: 'aloha-scan', params: {} }, { admin: true }),
    getLatest:    (id) => request('GET',  `/api/machines/${id}/aloha`, null, { admin: true }),
    triggerIndex:   (id) => request('POST', `/api/aloha/${id}/index/trigger`),
    triggerHistory: (id) => request('POST', `/api/aloha/${id}/history/trigger`),
    indexStatus:    (id) => request('GET',  `/api/aloha/${id}/index/status`),
  },

  // NF-Ce search + DANFE
  nfce: {
    search: (machineId, { dateFrom, dateTo, valueMin, valueMax, product, limit = 50, offset = 0 } = {}) => {
      const p = new URLSearchParams({ machineId })
      if (dateFrom)  p.set('dateFrom',  dateFrom)
      if (dateTo)    p.set('dateTo',    dateTo)
      if (valueMin != null && valueMin !== '') p.set('valueMin', valueMin)
      if (valueMax != null && valueMax !== '') p.set('valueMax', valueMax)
      if (product)   p.set('product',   product)
      p.set('limit', limit)
      p.set('offset', offset)
      return request('GET', `/api/aloha/search?${p}`)
    },
    getByChave: (machineId, chave) =>
      request('GET', `/api/aloha/nfce/${chave}?machineId=${machineId}`),
    downloadDanfe: async (machineId, chave, nNF) => {
      const res = await fetch(`${serverUrl}/api/aloha/nfce/${chave}/danfe?machineId=${machineId}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.blob()
    },
    sendEmail: (machineId, chave, toEmail, extraCCs = []) =>
      request('POST', `/api/aloha/nfce/${chave}/email`, { machineId, toEmail, extraCCs }),
    sendWhatsapp: (machineId, chave, toPhone, customerName = '') =>
      request('POST', `/api/aloha/nfce/${chave}/whatsapp`, { machineId, toPhone, customerName }),
  },

  // Health
  health: () => request('GET', '/health'),
  getIntegrationsStatus: () => request('GET', '/api/status/integrations'),

  // Reports
  getBiosReport:   ()     => request('GET', '/api/reports/bios'),
  downloadBiosPdf: async () => {
    const res = await fetch(`${serverUrl}/api/reports/bios/pdf`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.blob()
  },

  // Settings
  getSettings:    ()     => request('GET', '/api/settings'),
  updateSettings: (data) => request('PUT', '/api/settings', data, { admin: true }),

  // RH -- Relogios e Funcionarios
  rh: {
    getClockStatus:  () =>
      request('GET', '/api/rh/clocks/status', undefined, { authed: true }),
    getEmployees:    () =>
      request('GET', '/api/rh/employees', undefined, { authed: true }),
    getOffboardLog:  (limit = 50) =>
      request('GET', `/api/rh/offboard-log?limit=${limit}`, undefined, { authed: true }),
    getOperationLog: (limit = 100, op = '') =>
      request('GET', `/api/rh/operation-log?limit=${limit}${op ? `&operation=${op}` : ''}`, undefined, { authed: true }),
    offboard:   (cpf, employeeName, triggeredBy) =>
      request('POST', '/api/rh/offboard',  { cpf, employeeName, triggeredBy }, { authed: true }),
    enroll:     (cpf, name, ref1, ref2, password, clockIps) =>
      request('POST', '/api/rh/enroll',    { cpf, name, ref1, ref2, password, clockIps }, { authed: true }),
    pollEnroll:  (jobId) =>
      request('GET', `/api/rh/enroll/${jobId}`, undefined, { authed: true }),
    updateCard: (cpf, ref2, clockIps) =>
      request('PUT',  '/api/rh/employee',  { cpf, ref2, clockIps }, { authed: true }),
    refreshClocks: (clockIps) =>
      request('POST', '/api/rh/employees/refresh', { clockIps }, { authed: true }),
    getLgpdInfo: () =>
      request('GET', '/api/rh/lgpd-info', undefined, { authed: true }),
    nextRef1: () =>
      request('GET', '/api/rh/next-ref1', undefined, { authed: true }),
    markClockNew: (ip) =>
      request('POST', `/api/rh/clock/${ip}/mark-new`, undefined, { authed: true }),
    startAfdBackfill: (months, clockIps, triggeredBy) =>
      request('POST', '/api/rh/afd/backfill', { months, clockIps, triggeredBy }, { authed: true }),
    pollAfdBackfill: (jobId) =>
      request('GET', `/api/rh/afd/backfill/${jobId}`, undefined, { authed: true }),
    getAfdBackfillStatus: () =>
      request('GET', '/api/rh/afd/backfill', undefined, { authed: true }),
    resetAfdBackfill: () =>
      request('POST', '/api/rh/afd/backfill/reset', undefined, { authed: true }),
    // ips: lista de IPs pra forçar a releitura só dessas lojas (ex: faltou
    // uma loja específica) -- sem isso, roda o dia inteiro (todas as lojas).
    runAfdDaily: (date, ips) =>
      request('POST', '/api/rh/afd/daily/run', { ...(date ? { date } : {}), ...(ips?.length ? { ips } : {}) }, { authed: true }),
    rebootClock: (ip) =>
      request('POST', `/api/rh/clock/${ip}/reboot`, { offSeconds: 10, triggeredBy: 'dashboard' }, { authed: true, admin: true }),
    getAfdDailyLog: (date) =>
      request('GET', `/api/rh/afd/daily/log${date ? `?date=${date}` : ''}`, undefined, { authed: true }),
  },

  // Watchlist (acesso remoto) — CRUD de palavras-chave monitoradas
  watchlist: {
    list:      ()              => request('GET',    '/api/watchlist', null, { admin: true }),
    create:    (keyword)       => request('POST',   '/api/watchlist', { keyword }, { admin: true }),
    setActive: (id, active)    => request('PUT',    `/api/watchlist/${id}`, { active }, { admin: true }),
    remove:    (id)            => request('DELETE', `/api/watchlist/${id}`, null, { admin: true }),
  },

  // Comandos de instalação (agente e painel) — o texto fica só no banco do servidor
  installCommands: {
    list: ()             => request('GET', '/api/install-commands', null, { admin: true }),
    save: (key, command) => request('PUT', `/api/install-commands/${key}`, { command }, { admin: true }),
  },

  // Sessão ao vivo (acesso remoto) — start/stop; o stream em si é WebSocket direto
  // (ver dashboard/src/hooks/useLiveSession.js), não passa por aqui.
  live: {
    start: (machineId, mode)        => request('POST', `/api/live/${machineId}/start`, { mode }, { admin: true }),
    stop:  (sessionId, recorded)    => request('POST', `/api/live/${sessionId}/stop`, { recorded: !!recorded }, { admin: true }),
    getFileUploadUrl: (sessionId, fileName, fileSize) =>
      request('POST', `/api/live/${sessionId}/file/upload-url`, { fileName, fileSize }, { admin: true }),
    // Direção contrária (máquina remota -> operador) -- sem fileSize: o
    // tamanho só é conhecido quando o companion abre o arquivo pra ler.
    getFileDownloadUrl: (sessionId, fileName) =>
      request('POST', `/api/live/${sessionId}/file/download-url`, { fileName }, { admin: true }),
  },

  // Ponto remoto (REP-P/REP-A) — grupo específico de funcionários, fora do
  // relógio físico Henry Hexa. Rotas /admin/* exigem X-Admin-Secret.
  pontoRemoto: {
    listEmployees: ()                 => request('GET',   '/api/ponto-remoto/admin/employees', null, { admin: true }),
    createEmployee: (body)            => request('POST',  '/api/ponto-remoto/admin/employees', body, { admin: true }),
    setEmployeeActive: (id, active)   => request('PATCH', `/api/ponto-remoto/admin/employees/${id}`, { active }, { admin: true }),
    listEntries: (employeeId)         => request('GET',   `/api/ponto-remoto/admin/entries${employeeId ? `?employeeId=${employeeId}` : ''}`, null, { admin: true }),
    correctEntry: (id, body)          => request('POST',  `/api/ponto-remoto/admin/entries/${id}/correct`, body, { admin: true }),
  },

  // Bloqueio de IPs — alias block_range nos pfSenses das lojas
  ipBlock: {
    getStores: ()                  => request('GET',  '/api/ip-block/stores', null, { admin: true }),
    list:      (storeKey)          => request('GET',  `/api/ip-block/list${storeKey ? `?store=${encodeURIComponent(storeKey)}` : ''}`, null, { admin: true }),
    search:    (ip)                => request('GET',  `/api/ip-block/search?ip=${encodeURIComponent(ip)}`, null, { admin: true }),
    block:     (ip, stores, reason) => request('POST', '/api/ip-block/block',   { ip, stores, reason }, { admin: true }),
    unblock:   (ip, stores)        => request('POST', '/api/ip-block/unblock', { ip, stores },         { admin: true }),
    sync:      (stores)            => request('POST', '/api/ip-block/sync',    { stores },             { admin: true }),
  },

  // DR — Bare Metal Recovery
  dr: {
    setup:     (id)          => request('POST', `/api/dr/${id}/setup`),
    backupNow: (id)          => request('POST', `/api/dr/${id}/backup-now`),
    overview:  ()            => request('GET',  '/api/dr/overview'),
    history:   (id, days=28) => request('GET',  `/api/dr/${id}/history?days=${days}`),
  },

  // Zamak RMM (N-able N-sight)
  zamak: {
    getStatus:        ()      => request('GET',  '/api/zamak/status'),
    getDiscrepancies: ()      => request('GET',  '/api/zamak/discrepancies'),
    getThreats:       (store) => request('GET',  `/api/zamak/threats${store ? `?store=${encodeURIComponent(store)}` : ''}`),
    getPerformance:   (store) => request('GET',  `/api/zamak/performance${store ? `?store=${encodeURIComponent(store)}` : ''}`),
    getOutages:       (store) => request('GET',  `/api/zamak/outages${store ? `?store=${encodeURIComponent(store)}` : ''}`),
    triggerSync:      ()      => request('POST', '/api/zamak/sync'),
  },

  // Relatório TI por loja
  relatorio: {
    getStores:    (force = false)               => request('GET',    `/api/relatorio/stores${force ? `?force=true&_t=${Date.now()}` : ''}`),
    getTopics:    (store)                      => request('GET',    `/api/relatorio/topics/${encodeURIComponent(store)}`),
    createTopic:  (data)                       => request('POST',   '/api/relatorio/topics', data),
    updateTopic:  (id, data)                   => request('PUT',    `/api/relatorio/topics/${id}`, data),
    resolveTopic: (id)                         => request('DELETE', `/api/relatorio/topics/${id}`),
    moveTopic:    (id, store_name)             => request('PATCH',  `/api/relatorio/topics/${id}/move`, { store_name }),
    replicateTopic: (id, target_stores)        => request('POST',   `/api/relatorio/topics/${id}/replicate`, { target_stores }),
    generate:     (store, month)               => request('POST',   '/api/relatorio/generate', { store, month }, { authed: true }),
    saveFeedback: (store, month, text, runId)  => request('POST',   '/api/relatorio/feedback', { store_name: store, month, feedback_text: text, report_run_id: runId }),
    getHistory:   (store)                      => request('GET',    `/api/relatorio/history/${encodeURIComponent(store)}`),
    getFreshdesk: (store)                      => request('GET',    `/api/relatorio/freshdesk/${encodeURIComponent(store)}`),
    downloadDocx: async (store, month) => {
      const res = await fetch(`${serverUrl}/downloads/relatorios/relatorio_${encodeURIComponent(store.replace(/\s+/g,'_'))}_${month}.docx`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.blob()
    },
    uploadPhoto: async (file) => {
      const fd = new FormData()
      fd.append('photo', file)
      const res = await fetch(`${serverUrl}/api/relatorio/photos`, { method: 'POST', body: fd })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Upload falhou' }))
        throw new Error(err.error || 'Upload falhou')
      }
      return res.json() // { url }
    },
  },
}
