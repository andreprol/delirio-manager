import { useEffect, useRef, useCallback } from 'react'

// Troca o esquema da URL do servidor (http->ws, https->wss) e monta a query
// que o WebSocketServer em /live (server/services/liveSessionRelay.js)
// espera — mesmo formato que buildLiveWebSocketURL no agent (Go), só que o
// lado dashboard usa role=dashboard + dashboardToken em vez de
// role=companion + companionToken.
export function buildLiveSessionWsUrl(serverUrl, sessionId, dashboardToken) {
  const wsBase = serverUrl.replace(/^https/, 'wss').replace(/^http/, 'ws')
  const params = new URLSearchParams({ sessionId, role: 'dashboard', token: dashboardToken })
  return `${wsBase}/live?${params.toString()}`
}

// Converte uma coordenada de clique/mouse no espaço de EXIBIÇÃO do canvas
// (rect = canvas.getBoundingClientRect(), em pixels de tela do operador) pra
// coordenada no espaço da RESOLUÇÃO REAL da máquina remota (frameWidth/
// frameHeight) — o frame JPEG vem na resolução nativa da máquina, que quase
// nunca bate com o tamanho que o canvas ocupa na tela de quem está operando.
export function scaleInputCoordinate(clientX, clientY, rect, frameWidth, frameHeight) {
  const x = Math.round((clientX - rect.left) / rect.width * frameWidth)
  const y = Math.round((clientY - rect.top) / rect.height * frameHeight)
  return { x, y }
}

// Carimbo de 4 bytes ("WCAM") que o agent põe na frente de cada quadro de
// WEBCAM (agent/webcam_windows.go, webcamFrameMagic). O quadro de TELA é JPEG
// cru (começa com 0xFF 0xD8), então os dois nunca se confundem no mesmo WS.
export const WEBCAM_FRAME_MAGIC = [0x57, 0x43, 0x41, 0x4D]
export function isWebcamFrameHeader(bytes) {
  if (!bytes || bytes.length < WEBCAM_FRAME_MAGIC.length) return false
  for (let i = 0; i < WEBCAM_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== WEBCAM_FRAME_MAGIC[i]) return false
  }
  return true
}

const RECONNECT_DELAY_MS = 3000
// RECONNECT_DELAY_MAX_MS limita o backoff exponencial do retry infinito —
// achado 🟡 do code-reviewer: sem teto, uma queda prolongada (deploy,
// restart de VM) faria cada janela de Acesso Remoto aberta martelar o
// servidor com 1 handshake WS a cada 3s pra sempre, bem no momento em que
// ele pode estar mais sobrecarregado. 3s→6s→12s→24s→30s (teto), reseta pra
// 3s assim que uma conexão abre com sucesso.
const RECONNECT_DELAY_MAX_MS = 30000

// Códigos que o PRÓPRIO relay usa (ver liveSessionRelay.js) quando recusa a
// conexão ou encerra a sessão de propósito — nenhum deles se resolve
// reconectando no MESMO sessionId (a sessão em si já era, não é um blip de
// rede). Qualquer OUTRO código (1006 abnormal closure, 1001 going away,
// etc.) é tratado como queda transitória e tenta reconectar, já que o relay
// mantém a sessão viva no servidor independente do socket do dashboard cair
// (ver attachDashboardSocket/scheduleUnlockOnDashboardDisconnect) — só
// precisa reabrir o WS com o mesmo sessionId/token, o servidor reataca
// sozinho.
//
// 17/11/2026: separados em 2 grupos (eram 1 TERMINAL_CLOSE_CODES só) —
// achado testando reconexão persistente através de reboot (ver
// project_delirio_acesso_remoto_session_zero na memória): sessão não existe
// mais (4000) e companion caiu com a sessão ainda registrada (4005) são
// exatamente o que acontece quando a MÁQUINA reinicia — vale esperar ela
// voltar e abrir uma sessão NOVA sozinho, em vez de desistir de vez.
//
// Token inválido (4001) NÃO entra nesse grupo (achado 🔴 do code-reviewer,
// revisado contra server/services/liveSessionRelay.js: 4001 só é emitido
// quando a sessão AINDA EXISTE no registro do servidor e o token
// apresentado não bate com o dela — não é o que acontece num reboot
// (reboot derruba o companion → grace expira → sessão é REMOVIDA → 4000,
// ou 4005 dentro da grace). Tratar 4001 como "espera e abre sessão nova"
// abriria uma 2ª sessão pro mesmo machineId enquanto a sessão ANTIGA
// (token incompatível) continua viva no servidor, mascarando um bug real
// de auth/estado do cliente em vez de expor como erro visível.
//
// role inválido (4002) é bug de CLIENTE (nunca deveria acontecer de
// verdade, retry não resolveria nada); sessão substituída por janela mais
// nova (4003) é INTENCIONAL — retry brigaria com a janela nova; parada
// explícita via POST /stop (4004) tem que ser respeitada, nunca
// ressuscitada sozinha. Esses 3 (+4001) continuam terminais de verdade
// ('error').
const HARD_TERMINAL_CLOSE_CODES = new Set([4001, 4002, 4003, 4004])
// RETRY_ELIGIBLE_CLOSE_CODES: quem decide O QUE FAZER com isso é o
// chamador (ver status 'waiting-for-machine' em LiveSessionWindow.jsx,
// que faz polling de GET /api/machines/:id e abre uma sessão nova quando a
// máquina voltar) -- esta camada de socket só reporta o fato, não a
// política de retry.
const RETRY_ELIGIBLE_CLOSE_CODES = new Set([4000, 4005])

// 4000 não quer dizer só "a sessão acabou": as sessões ficam na memória de
// cada VM do par HA e o balanceador não tem afinidade, então o WebSocket pode
// cair na VM que não registrou esta sessão. Cada conexão nova é sorteada de
// novo, por isso tentar a MESMA sessão algumas vezes acha a VM certa. Abrir
// outra na hora (como era até 23/12/2026) deixava a primeira órfã, com a
// máquina capturando a tela pra sempre. 8 tentativas: chance de errar todas
// ~0,2%, e ~2s a mais no caso em que a máquina reiniciou de verdade.
const SESSION_NOT_FOUND_CODE = 4000
const WRONG_SERVER_MAX_RETRIES = 8
const WRONG_SERVER_RETRY_DELAY_MS = 250

// useLiveSession conecta no WS /live como role=dashboard, desenha cada frame
// recebido no canvas apontado por canvasRef, e expõe sendInput pra mandar
// eventos de mouse/teclado de volta. O componente (LiveSessionWindow) só
// registra os listeners de mouse/teclado em mode normal, mas isso por si só
// não é garantia estrutural — um guard esquecido no componente mandaria
// input numa sessão Shadow sem nenhuma segunda barreira do lado cliente. Por
// isso sendInput também recusa (defesa em profundidade, mesmo princípio do
// relay no servidor — liveSessionRelay.routeMessage nunca repassa input em
// Shadow mesmo que o dashboard mande por engano/bug).
export function useLiveSession({ serverUrl, sessionId, dashboardToken, mode, canvasRef, webcamCanvasRef, onStatusChange, onFileTransferStatus, onSessionInfo, onCaptureStatus, onWebcamStatus, onMachineAnswered, onRemoteDirListing, onClipboardFileResult, onClipboardSequenceResult, onRemoteFolderPickResult }) {
  const wsRef = useRef(null)
  const reconnectAttemptsRef = useRef(0)
  // Zerado só por mensagem recebida, não no onopen: o servidor errado também
  // aceita a conexão antes de fechar com 4000.
  const wrongServerRetriesRef = useRef(0)
  const frameSizeRef = useRef({ width: 0, height: 0 })
  const mountedRef = useRef(true)
  const modeRef = useRef(mode)
  modeRef.current = mode
  // remoteDirRequestIdRef/latestRemoteDirRequestIdRef: correlação de
  // list-remote-dir -- achado 🟡 do code-reviewer: cada pedido roda numa
  // goroutine própria no companion, sem ordem garantida de conclusão. 2
  // navegações rápidas (ex: entrar numa pasta de rede lenta, depois "⬆"
  // pra uma rápida) podiam ter a resposta mais LENTA chegar DEPOIS e fazer
  // a UI "voltar" pra um diretório já abandonado. Só a resposta cujo id
  // bate com o do ÚLTIMO pedido enviado é repassada pro componente.
  const remoteDirRequestIdRef = useRef(0)
  const latestRemoteDirRequestIdRef = useRef(null)
  // clipboardFileRequestIdRef/latestClipboardFileRequestIdRef: mesma
  // correlação de remoteDirRequestIdRef acima -- 2 Ctrl+C em sequência
  // rápida (comum, operador copia vários arquivos um atrás do outro) não
  // pode deixar a resposta do PRIMEIRO pedido (mais lenta por qualquer
  // motivo) sobrescrever o clipboard local com o arquivo ERRADO depois da
  // resposta do segundo já ter sido tratada.
  const clipboardFileRequestIdRef = useRef(0)
  const latestClipboardFileRequestIdRef = useRef(null)
  // clipboardSequenceRequestIdRef/latestClipboardSequenceRequestIdRef:
  // mesma correlação, pro round-trip BASELINE separado (ver
  // sendClipboardGetSequence) -- disparado no instante do Ctrl+C, antes do
  // clipboard-get-file (que só sai 400ms depois).
  const clipboardSequenceRequestIdRef = useRef(0)
  const latestClipboardSequenceRequestIdRef = useRef(null)
  // browseFolderRequestIdRef/latestBrowseFolderRequestIdRef: mesma
  // correlação de remoteDirRequestIdRef acima -- um 2º clique no botão
  // "📂" (ex: cancelou o dialog anterior sem querer, clicou de novo) não
  // pode deixar a resposta do pedido ABANDONADO navegar pra um caminho
  // que o operador já não está mais esperando.
  const browseFolderRequestIdRef = useRef(0)
  const latestBrowseFolderRequestIdRef = useRef(null)

  const notifyStatus = useCallback((status) => {
    onStatusChange?.(status)
  }, [onStatusChange])

  const drawFrameTo = useCallback(async (data, targetRef, isScreen) => {
    if (!(data instanceof Blob)) return
    // try/catch em volta de createImageBitmap: achado real em produção
    // (André, 11/11/2026) -- um bug no relay (ver liveSessionRelay.js,
    // isBinary) fazia mensagens de TEXTO (status de transferência de
    // arquivo) chegarem aqui como se fossem frame de vídeo, e
    // createImageBitmap lançava "InvalidStateError: source image could not
    // be decoded" como unhandled rejection, sem nenhum aviso visível na UI.
    // Já corrigido na origem (relay preserva o opcode agora), mas qualquer
    // outro frame corrompido/incompleto no futuro (perda de pacote, etc.)
    // cairia no mesmo buraco sem isto -- só loga e descarta o frame, não
    // trava a sessão inteira por causa de 1 frame ruim.
    let bitmap
    try {
      bitmap = await createImageBitmap(data)
    } catch (err) {
      console.warn('[useLiveSession] frame descartado, falha ao decodificar:', err?.message)
      return
    }
    // try/finally (não só o try acima): achado do code-reviewer -- se
    // drawImage/getContext falhar, sem isto a exceção escaparia sem catch
    // (unhandled rejection de novo, o exato problema que este fix existe
    // pra eliminar) E bitmap.close() nunca rodaria, vazando o recurso do
    // ImageBitmap decodificado com sucesso.
    try {
      // frameSizeRef guia o escalonamento do input do mouse -- só a TELA conta,
      // nunca a webcam (que não recebe clique).
      if (isScreen) frameSizeRef.current = { width: bitmap.width, height: bitmap.height }
      const canvas = targetRef?.current
      if (canvas) {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width
          canvas.height = bitmap.height
        }
        const ctx = canvas.getContext('2d')
        ctx.drawImage(bitmap, 0, 0)
      }
    } catch (err) {
      console.warn('[useLiveSession] falha ao desenhar frame decodificado:', err?.message)
    } finally {
      bitmap.close?.()
    }
  }, [])

  // routeBinaryFrame separa quadro de TELA (JPEG cru) de quadro de WEBCAM
  // (carimbo WCAM) na MESMA conexão. O sniff de 4 bytes é barato; webcam só
  // chega quando o operador liga.
  const routeBinaryFrame = useCallback(async (blob) => {
    if (!(blob instanceof Blob)) return
    let head
    try {
      head = new Uint8Array(await blob.slice(0, WEBCAM_FRAME_MAGIC.length).arrayBuffer())
    } catch {
      return
    }
    if (isWebcamFrameHeader(head)) {
      if (webcamCanvasRef) drawFrameTo(blob.slice(WEBCAM_FRAME_MAGIC.length), webcamCanvasRef, false)
      return
    }
    drawFrameTo(blob, canvasRef, true)
  }, [drawFrameTo, canvasRef, webcamCanvasRef])

  const connect = useCallback(() => {
    if (!mountedRef.current) return
    const url = buildLiveSessionWsUrl(serverUrl, sessionId, dashboardToken)
    const ws = new WebSocket(url)
    wsRef.current = ws
    let answered = false

    ws.onopen = () => {
      reconnectAttemptsRef.current = 0
      notifyStatus('connected')
      // O agent repete o aviso enquanto houver problema: o de antes da queda
      // pode já não valer.
      onCaptureStatus?.(null)
    }
    ws.onmessage = (e) => {
      wrongServerRetriesRef.current = 0
      if (!answered) {
        answered = true
        onMachineAnswered?.()
      }
      // Mensagens de texto são status de transferência de arquivo (JSON) —
      // o companion manda file-transfer-progress/-done/-error pelo mesmo WS
      // que já carrega os frames binários (JPEG) de vídeo. Frames de vídeo
      // nunca são string, então esse branch não adiciona overhead ao
      // caminho binário (drawFrame).
      if (typeof e.data === 'string') {
        try {
          const msg = JSON.parse(e.data)
          // file-download-* (direção remoto->operador) reusa o MESMO
          // callback -- LiveSessionWindow.jsx distingue pelo msg.type.
          if (msg.type?.startsWith('file-transfer-') || msg.type?.startsWith('file-download-')) onFileTransferStatus?.(msg)
          // session-info: username real da máquina remota, mandado 1x pelo
          // companion no início da sessão (ver agent/livesession_windows.go,
          // sendSessionInfo) -- substitui o fallback literal "Loja" que o
          // destino default de transferência de arquivo usava antes.
          else if (msg.type === 'session-info') onSessionInfo?.(msg)
          // capture-status: a captura na máquina está sem imagem (toda preta
          // ou só falhando), com o motivo -- ver agent/livecapture_windows.go.
          else if (msg.type === 'capture-status') onCaptureStatus?.(msg)
          // webcam-status: estado da webcam da máquina remota (on/off/in-use/
          // no-camera/error) -- ver agent/webcam_controller_windows.go. O
          // painel liga/desliga o visor e mostra o aviso de "em uso".
          else if (msg.type === 'webcam-status') onWebcamStatus?.(msg)
          // companion-reconnecting/-reconnected: o companion caiu de forma
          // inesperada mas o relay dá uma folga antes de matar a sessão de
          // vez (liveSessionRelay.js, companionLostGraceMs) -- o socket
          // dashboard↔servidor nunca cai nesse meio tempo, só os frames
          // param de chegar. Sem avisar a UI, a tela ficava congelada no
          // último frame sem nenhuma explicação, indistinguível de um
          // travamento de verdade. 'reconnecting' é só um status
          // intermediário; 'connected' de novo quando o companion volta.
          else if (msg.type === 'companion-reconnecting') notifyStatus('reconnecting')
          else if (msg.type === 'companion-reconnected') notifyStatus('connected')
          // remote-dir-listing/-error: resposta a list-remote-dir (ver
          // sendListRemoteDir abaixo) -- painel remoto do navegador de
          // arquivos dual-pane (FileBrowserModal.jsx). Descarta resposta
          // de um pedido já abandonado (ver remoteDirRequestIdRef acima).
          else if (msg.type === 'remote-dir-listing' || msg.type === 'remote-dir-error') {
            if (msg.requestId === latestRemoteDirRequestIdRef.current) onRemoteDirListing?.(msg)
          }
          // remote-folder-picked/-cancelled/-error: resposta a
          // browse-remote-folder (ver sendBrowseRemoteFolder abaixo) --
          // dialog nativo "Procurar pasta" aberto NA TELA remota (ver
          // agent/folderpicker_windows.go). Mesmo descarte-se-abandonado
          // de remote-dir-listing acima.
          else if (msg.type === 'remote-folder-picked' || msg.type === 'remote-folder-pick-cancelled' || msg.type === 'remote-folder-pick-error') {
            if (msg.requestId === latestBrowseFolderRequestIdRef.current) onRemoteFolderPickResult?.(msg)
          }
          // clipboard-file-result: resposta a clipboard-get-file (ver
          // sendClipboardGetFile abaixo) -- fluxo Ctrl+C remoto->local
          // (LiveSessionWindow.jsx). Mesma descarte-se-abandonado de
          // remote-dir-listing acima.
          else if (msg.type === 'clipboard-file-result') {
            if (msg.requestId === latestClipboardFileRequestIdRef.current) onClipboardFileResult?.(msg)
          }
          // clipboard-sequence-result: resposta a clipboard-get-sequence
          // (ver sendClipboardGetSequence abaixo) -- baseline separado do
          // clipboard-file-result acima, própria correlação de requestId.
          else if (msg.type === 'clipboard-sequence-result') {
            if (msg.requestId === latestClipboardSequenceRequestIdRef.current) onClipboardSequenceResult?.(msg)
          }
        } catch { /* mensagem de texto nao-JSON, ignora */ }
        return
      }
      routeBinaryFrame(e.data)
    }
    ws.onclose = (event) => {
      if (!mountedRef.current) return
      if (HARD_TERMINAL_CLOSE_CODES.has(event.code)) {
        // Achado real em produção (André, 11/11/2026): antes só tentava
        // reconectar 1x e desistia pra sempre — qualquer 2ª queda (comum em
        // rede de loja instável) deixava a sessão morta até fechar e reabrir
        // a janela manualmente. Agora só desiste de verdade quando o PRÓPRIO
        // servidor recusou de propósito e não faz sentido nenhum retentar
        // (ver HARD_TERMINAL_CLOSE_CODES) — qualquer outra queda tenta pra
        // sempre, até o componente desmontar.
        notifyStatus('error')
        return
      }
      if (event.code === SESSION_NOT_FOUND_CODE && wrongServerRetriesRef.current < WRONG_SERVER_MAX_RETRIES) {
        wrongServerRetriesRef.current += 1
        notifyStatus('connecting')
        setTimeout(() => { if (mountedRef.current) connect() }, WRONG_SERVER_RETRY_DELAY_MS)
        return
      }
      if (RETRY_ELIGIBLE_CLOSE_CODES.has(event.code)) {
        // Sessão/token genuinamente inválidos ou companion sumiu --
        // plausivelmente a MÁQUINA reiniciou, não um blip de rede. Reabrir
        // o MESMO sessionId não resolve (o servidor já descartou essa
        // sessão) -- quem decide o que fazer a partir daqui é o chamador
        // (status 'waiting-for-machine', ver LiveSessionWindow.jsx), não
        // esta camada de socket.
        notifyStatus('waiting-for-machine')
        return
      }
      notifyStatus('disconnected')
      // Jitter (0.5x-1.5x do delay calculado) -- achado do code-reviewer:
      // sem isso, múltiplas janelas de Acesso Remoto abertas ao mesmo tempo
      // (ou reabertas juntas após um erro) recalculam o mesmo delay
      // determinístico e martelam o servidor no mesmo instante a cada
      // tentativa.
      const baseDelay = Math.min(RECONNECT_DELAY_MS * 2 ** reconnectAttemptsRef.current, RECONNECT_DELAY_MAX_MS)
      const delay = baseDelay * (0.5 + Math.random())
      reconnectAttemptsRef.current += 1
      setTimeout(() => { if (mountedRef.current) connect() }, delay)
    }
    ws.onerror = () => { ws.close() }
  }, [serverUrl, sessionId, dashboardToken, routeBinaryFrame, notifyStatus, onFileTransferStatus, onSessionInfo, onCaptureStatus, onWebcamStatus, onMachineAnswered, onRemoteDirListing, onClipboardFileResult, onClipboardSequenceResult, onRemoteFolderPickResult])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      wsRef.current?.close()
    }
  }, [])

  // Conecta só quando os 3 parâmetros de verdade chegarem — achado em
  // produção (tela preta + janela travada, sem fechar): LiveSessionWindow
  // chama este hook incondicionalmente desde o 1º render, com `session`
  // ainda null (os dados só chegam depois, por IPC — ver onLiveSessionInit)
  // — serverUrl/sessionId/dashboardToken vinham undefined, e
  // buildLiveSessionWsUrl (`undefined.replace(...)`) lançava exceção dentro
  // do efeito, derrubando a árvore React inteira antes mesmo do efeito que
  // escuta 'live-session-cleanup-and-close' chegar a rodar — por isso a
  // janela nem desenhava nada nem fechava com o X.
  //
  // hasConnectedRef garante só 1 tentativa real de conexão inicial mesmo
  // que o efeito rode de novo (ex: mode mudando de referência) — o próprio
  // ws.onclose (ver connect acima) já cuida de toda reconexão depois disso.
  const hasConnectedRef = useRef(false)
  useEffect(() => {
    if (hasConnectedRef.current) return
    if (!serverUrl || !sessionId || !dashboardToken) return
    hasConnectedRef.current = true
    connect()
  }, [serverUrl, sessionId, dashboardToken, connect])

  // reconnect: pro caso 'waiting-for-machine' (ver RETRY_ELIGIBLE_CLOSE_CODES
  // acima) -- o chamador (LiveSessionWindow.jsx) obtém um sessionId/token
  // NOVO (api.live.start de novo) e atualiza as props deste hook; connect()
  // já reflete os valores novos (closure via useCallback), mas o efeito de
  // conexão inicial acima nunca dispara de novo sozinho (hasConnectedRef já
  // é true desde a 1ª conexão) -- reconnect chama connect() explicitamente,
  // resetando o backoff (é uma sessão NOVA, não uma continuação da anterior).
  const reconnect = useCallback(() => {
    reconnectAttemptsRef.current = 0
    wrongServerRetriesRef.current = 0
    connect()
  }, [connect])

  const sendInput = useCallback((msg) => {
    if (modeRef.current !== 'normal') return
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg))
    }
  }, [])

  // sendWebcamControl liga/desliga a webcam remota. SEM a trava de modo do
  // sendInput: ver câmera é observação, liberada também em Shadow (o relay e o
  // companion aplicam a mesma exceção).
  const sendWebcamControl = useCallback((on) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: on ? 'webcam-start' : 'webcam-stop' }))
    }
  }, [])

  // sendWebcamKillHolder pede ao agent que encerre o programa que está segurando
  // a câmera e reabra a captura. COM a trava de Normal (diferente de
  // sendWebcamControl): encerrar um processo é ação de controle, não observação
  // -- em Shadow nem é enviado (o relay e o companion também só aceitam em
  // Normal). O agent re-detecta o holder e mata só ele; o painel não manda PID.
  const sendWebcamKillHolder = useCallback(() => {
    if (modeRef.current !== 'normal') return
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'webcam-kill-holder' }))
    }
  }, [])

  const sendMouseEvent = useCallback((type, clientX, clientY, button) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const { x, y } = scaleInputCoordinate(clientX, clientY, rect, frameSizeRef.current.width, frameSizeRef.current.height)
    sendInput({ type, x, y, button })
  }, [canvasRef, sendInput])

  // sendMouseWheel: rolagem do mouse/trackpad local -> mouse_event
  // MOUSEEVENTF_WHEEL remoto (ver agent/input_windows.go, injectMouseWheel).
  // Achado 03/12/2026 (André): só dava pra rolar arraste manual na barra --
  // nunca existiu encaminhamento de wheel, feature ausente desde sempre, não
  // regressão. deltaY do navegador: positivo = rolar PRA BAIXO (conteúdo
  // sobe); Win32 WHEEL_DELTA: positivo = rolar PRA CIMA (longe do operador)
  // -- sinal invertido de propósito (-deltaY) pra bater com a direção real
  // da rolagem.
  const sendMouseWheel = useCallback((deltaY) => {
    sendInput({ type: 'mousewheel', delta: Math.round(-deltaY) })
  }, [sendInput])

  const sendKeyEvent = useCallback((type, keyCode) => {
    sendInput({ type, keyCode })
  }, [sendInput])

  // sendClipboardPaste manda o texto do clipboard LOCAL do operador pro
  // companion, que seta o clipboard remoto e já injeta Ctrl+V (ver
  // agent/input_windows.go injectClipboardPaste) — usado pelo Ctrl+V
  // interceptado em LiveSessionWindow.jsx, nunca repassa o keydown/keyup cru
  // de 'V' pro companion (colaria o clipboard REMOTO em vez do local).
  const sendClipboardPaste = useCallback((text) => {
    sendInput({ type: 'clipboard-paste', text })
  }, [sendInput])

  // sendFileTransfer manda o comando leve pro companion baixar o arquivo
  // do Blob (downloadUrl ja e a SAS de leitura, gerada pelo servidor) —
  // ver agent/filetransfer_windows.go (branch separada, ja mergeada/revisada).
  const sendFileTransfer = useCallback((downloadUrl, fileName, destDir) => {
    sendInput({ type: 'file-transfer', downloadUrl, fileName, destDir })
  }, [sendInput])

  // sendFileDownload: direção contrária (máquina remota -> operador) — o
  // companion lê remotePath (arquivo NELE, do ponto de vista do operador) e
  // sobe pro mesmo blob que uploadUrl assina (SAS de escrita gerada pelo
  // servidor); o dashboard baixa depois via downloadUrl, quando o companion
  // avisar 'file-download-done' (ver LiveSessionWindow.jsx).
  const sendFileDownload = useCallback((remotePath, uploadUrl) => {
    sendInput({ type: 'file-download', remotePath, uploadUrl })
  }, [sendInput])

  // sendListRemoteDir pede o conteúdo de um diretório remoto -- painel
  // remoto do navegador de arquivos dual-pane. remoteDir vazio abre em
  // %USERPROFILE%\Desktop (ver agent/filetransfer_windows.go, listRemoteDir).
  // requestId sempre cresce e nunca repete -- o companion ecoa de volta, e
  // só a resposta com o id do ÚLTIMO pedido enviado é aceita (ver onmessage acima).
  const sendListRemoteDir = useCallback((remoteDir) => {
    remoteDirRequestIdRef.current += 1
    latestRemoteDirRequestIdRef.current = remoteDirRequestIdRef.current
    sendInput({ type: 'list-remote-dir', remoteDir, requestId: remoteDirRequestIdRef.current })
  }, [sendInput])

  // sendBrowseRemoteFolder pede pro companion abrir o dialog nativo
  // "Procurar pasta" do Windows NA TELA remota -- mesma sessão que o
  // companion já captura/injeta input, então o dialog aparece no vídeo e é
  // clicável pelo mesmo controle remoto que já existe (ver
  // agent/folderpicker_windows.go). requestId: mesma correlação de
  // sendListRemoteDir acima.
  const sendBrowseRemoteFolder = useCallback(() => {
    browseFolderRequestIdRef.current += 1
    latestBrowseFolderRequestIdRef.current = browseFolderRequestIdRef.current
    sendInput({ type: 'browse-remote-folder', requestId: browseFolderRequestIdRef.current })
  }, [sendInput])

  // abandonBrowseRemoteFolder: desarma a correlação do ÚLTIMO pedido de
  // browse-remote-folder sem mandar nada novo -- achado 🟠 do
  // code-reviewer (14/11/2026): o timeout de segurança do dashboard
  // (LiveSessionWindow.jsx, browsingRemoteTimeoutMs) destravava a UI e
  // mostrava erro, mas sem isto o requestId continuava "válido" — se a
  // resposta REAL do dialog chegasse bem depois (operador demorou mais de
  // 2min escolhendo a pasta), ela ainda batia e navegava o painel remoto
  // sozinho, horas depois do operador já ter visto "não respondeu a
  // tempo". Mesmo efeito de um 2º sendBrowseRemoteFolder "abandonar" o
  // pedido anterior, só que sem mandar mensagem nova nenhuma.
  const abandonBrowseRemoteFolder = useCallback(() => {
    latestBrowseFolderRequestIdRef.current = null
  }, [])

  // sendClipboardGetFile pergunta ao companion o que tem de ARQUIVO no
  // clipboard REMOTO agora -- disparado depois de um Ctrl+C dentro da
  // sessão (ver LiveSessionWindow.jsx), que continua sendo encaminhado
  // pro remoto normalmente (nunca interceptado, ao contrário do Ctrl+V).
  // requestId: mesma correlação de sendListRemoteDir acima.
  const sendClipboardGetFile = useCallback(() => {
    clipboardFileRequestIdRef.current += 1
    latestClipboardFileRequestIdRef.current = clipboardFileRequestIdRef.current
    sendInput({ type: 'clipboard-get-file', requestId: clipboardFileRequestIdRef.current })
  }, [sendInput])

  // sendClipboardGetSequence pede o número de sequência ATUAL do clipboard
  // remoto -- round-trip BASELINE, disparado no instante do Ctrl+C (antes
  // do Explorer da loja processar a cópia), comparado depois contra o
  // sequence devolvido por clipboard-get-file (achado 🟠 do
  // code-reviewer: sem isso, um Ctrl+C que não pegou nada baixava e colava
  // em silêncio um arquivo VELHO que já estava no clipboard remoto).
  const sendClipboardGetSequence = useCallback(() => {
    clipboardSequenceRequestIdRef.current += 1
    latestClipboardSequenceRequestIdRef.current = clipboardSequenceRequestIdRef.current
    sendInput({ type: 'clipboard-get-sequence', requestId: clipboardSequenceRequestIdRef.current })
  }, [sendInput])

  return { sendInput, sendWebcamControl, sendWebcamKillHolder, sendMouseEvent, sendMouseWheel, sendKeyEvent, sendClipboardPaste, sendFileTransfer, sendFileDownload, sendListRemoteDir, sendBrowseRemoteFolder, abandonBrowseRemoteFolder, sendClipboardGetFile, sendClipboardGetSequence, reconnect }
}
