import { useState, useEffect, useRef, useCallback } from 'react'
import { useLiveSession } from '../hooks/useLiveSession'
import { useNormalWindowVisibility } from '../hooks/useNormalWindowVisibility'
import { api, setServerUrl, setAdminSecret } from '../api'
import { FileBrowserModal } from './FileBrowserModal'

const MOUSE_BUTTON = { 0: 'left', 2: 'right' }

// Motivos de "capture-status" (agent/livecapture_windows.go,
// captureProblemReason). Motivo desconhecido (agent mais novo) usa o padrão.
const NO_IMAGE_DEFAULT = 'A máquina está sem imagem. O monitor pode estar em economia de energia: mexa o mouse aqui.'
const NO_IMAGE_TEXT = {
  'remote-desktop': 'O usuário está por Área de Trabalho Remota e a máquina não entregou a imagem dele. Se a janela estiver minimizada no computador dele, peça para abrir.',
  disconnected: 'O usuário fechou a Área de Trabalho Remota. Sem ela aberta, o Windows não gera imagem.',
  locked: 'O Windows está bloqueado e a tela de bloqueio está sem imagem.',
  'login-screen': 'A tela de login ou de bloqueio está sem imagem. O monitor pode estar em economia de energia: mexa o mouse aqui.',
}

const VK_LWIN = 91
const VK_RWIN = 92

// Ctrl (esquerdo) + 'V' — mesmos VKs de EMERGENCY_RELEASE_KEYCODES/onKeyDown.
const VK_CONTROL = 17
const VK_V = 86
// 'C' -- Ctrl+C remoto->local (ver handleCtrlCFromRemote), nunca
// interceptado/bloqueado (ao contrário de Ctrl+V) -- continua sendo
// encaminhado normal pro remoto, só dispara um efeito colateral a mais.
const VK_C = 67

// ctrlCRemoteClipboardDelayMs: espera depois de encaminhar o Ctrl+C antes
// de perguntar ao companion o que ficou no clipboard remoto -- dar tempo
// do Explorer da loja processar o comando de cópia (síncrono do lado DELE,
// a única demora real é o round-trip de rede dos 2 eventos de teclado
// sintéticos até lá chegarem).
const ctrlCRemoteClipboardDelayMs = 400

// clipboardDownloadTimeoutMs: se o 'download-done' REAL (onDownloadDone)
// não chegar dentro desse tempo depois do companion avisar
// 'file-download-done', desiste e destrava a UI -- rede de segurança, ver
// clipboardDownloadTimeoutRef.
const clipboardDownloadTimeoutMs = 30000

// clipboardFileResultTimeoutMs: se 'clipboard-file-result' nunca chegar
// depois de sendClipboardGetFile (agent desatualizado sem o case, WS caído,
// relay engolindo a mensagem), sem isto o Ctrl+C+Ctrl+V falha em total
// silêncio -- nenhum dos 2 branches de handleClipboardFileResult roda (nem
// o de sucesso, nem o de "path vazio", que também é silencioso por
// design). Achado 03/12/2026 (André: "não aparece erro, o arquivo
// simplesmente não vai"). Generoso (3s) pra não disparar em falso numa
// rede só um pouco mais lenta -- o round-trip normal é bem mais rápido que
// isso.
const clipboardFileResultTimeoutMs = 3000

// waitingForMachineTimeoutMs/waitingForMachinePollMs: status
// 'waiting-for-machine' (reconexão persistente através de reboot, ver
// pendingAutoReconnectRef abaixo) -- 8min é generoso pro boot completo
// normal (2-3min) + alguma folga pra Windows Update ocasional (já visto
// levar ~15-20min em casos raros, mas não dá pra deixar o operador
// esperando indefinidamente por um caso raro; se estourar, mostra erro de
// verdade e o operador decide).
const waitingForMachineTimeoutMs = 8 * 60 * 1000
const waitingForMachinePollMs = 5000
// Reaberturas seguidas sem nenhuma resposta da máquina até desistir. Cada uma
// leva 90s (firstCompanionGraceMs no servidor): dá tempo de um boot com login.
const maxReopensWithoutAnswer = 5

// Lista fixa pro botão de emergência "Liberar teclas travadas" — não
// depende do rastreamento de heldKeysRef (que só sabe o que ESTA janela
// viu desde que foi aberta); solta por garantia as modificadoras mais
// perigosas de travar, mesmo que o keydown tenha acontecido antes da
// sessão atual ou por um caminho que o rastreamento não previu.
const EMERGENCY_RELEASE_KEYCODES = [91, 92, 17, 162, 163, 18, 164, 165, 16, 160, 161]

// VK_SHIFT (genérico, 0x10) -- usado só pra SINTETIZAR o modificador no
// combo abaixo (SendInput do lado do agent aceita o VK genérico numa
// injeção sintética; é diferente do lado winkeyhook, que vê o VK já
// distinguido por lado no hook de baixo nível, ver winkeyhook/hookstate.go).
const VK_SHIFT = 16
const VK_S = 83

// WIN_COMBO_KEYS traduz os eventos que o winkeyhook manda ("win+r" etc, ver
// electron/main.js) pra sequência de keyCodes que acompanham Win, na ordem
// em que descem (e sobem na ordem inversa) -- mesmos valores que o VK_* do
// Win32 e o keyCode que o navegador usa pra letras (82='R', 69='E', 68='D'),
// sem precisar de tradução adicional. 'win+shift+s' precisa do modificador
// Shift explícito na sequência (recorte de tela, Ferramenta de Captura) --
// winkeyhook já rastreia Shift à parte pra reportar esse nome (ver
// hookstate.go, supportedShiftCombos).
const WIN_COMBO_KEYS = {
  'win+r': [82],
  'win+e': [69],
  'win+d': [68],
  'win+shift+s': [VK_SHIFT, VK_S],
}

export function LiveSessionWindow() {
  const [session, setSession] = useState(null) // { sessionId, machineId, mode, dashboardToken, serverUrl }
  const [status, setStatus] = useState('connecting')
  // statusRef: leitura síncrona de status dentro dos listeners de
  // teclado (window.addEventListener, registrados 1x por sessão/modo, não
  // por mudança de status — ver efeito de onKeyDown/onKeyUp abaixo) sem
  // precisar incluir `status` na dependência do efeito, o que
  // reatacharia os listeners a cada reconexão (mesmo padrão de modeRef em
  // useLiveSession.js).
  const statusRef = useRef(status)
  statusRef.current = status
  const [recording, setRecording] = useState(false)
  const [inputLocked, setInputLocked] = useState(false)
  // remoteUser chega pelo WS (session-info, mandado 1x pelo companion no
  // início da sessão) -- nunca pelo IPC live-session-init, que não carrega
  // esse campo (achado real 12/11/2026: session.remoteUser era lido mas
  // NUNCA setado em lugar nenhum, defaultDestDir sempre caía no fallback
  // literal "Loja", que quase nunca batia com o usuário de verdade logado
  // na loja). null até a mensagem chegar -- nesse meio-tempo o placeholder
  // abaixo pede confirmação em vez de mentir um caminho provavelmente errado.
  const [remoteUser, setRemoteUser] = useState(null)
  const handleSessionInfo = useCallback((msg) => { setRemoteUser(msg.remoteUser) }, [])
  const [noImageReason, setNoImageReason] = useState(null)
  const handleCaptureStatus = useCallback((msg) => {
    setNoImageReason(!msg || msg.state === 'ok' ? null : (msg.reason || 'unknown'))
  }, [])
  const reopensWithoutAnswerRef = useRef(0)
  const [machineSilent, setMachineSilent] = useState(false)
  const handleMachineAnswered = useCallback(() => { reopensWithoutAnswerRef.current = 0 }, [])
  const [recordingSecs, setRecordingSecs] = useState(0)
  const canvasRef = useRef(null)
  // Webcam da máquina remota: webcamRequested = o operador pediu ver;
  // webcamState = o que a máquina reportou (on/off/in-use/no-camera/error).
  const webcamCanvasRef = useRef(null)
  const [webcamRequested, setWebcamRequested] = useState(false)
  const [webcamState, setWebcamState] = useState(null)
  // Quando a câmera está "in-use", o agent diz QUAL programa a segura (holder) e,
  // se for um processo encerrável, o holderPid -- aí o painel oferece encerrá-lo.
  const [webcamHolder, setWebcamHolder] = useState(null)
  const [webcamHolderPid, setWebcamHolderPid] = useState(null)
  const handleWebcamStatus = useCallback((msg) => {
    setWebcamState(msg?.state || null)
    setWebcamHolder(msg?.holder || null)
    setWebcamHolderPid(msg?.holderPid || null)
  }, [])
  const mediaRecorderRef = useRef(null)
  const recordingTimerRef = useRef(null)
  const startedAtRef = useRef(null)
  const sessionRef = useRef(null)
  const recordingSecsRef = useRef(0)
  const endSessionPromiseRef = useRef(null)
  const stoppingRef = useRef(null)
  const wasRecordingRef = useRef(false)
  const [ending, setEnding] = useState(false)
  const [closeError, setCloseError] = useState(null)
  const [recordingError, setRecordingError] = useState(null)

  // "Copiar área" — recorta um pedaço do canvas (já renderizado, sem pedir
  // nada novo ao companion remoto) e escreve como imagem no clipboard LOCAL
  // (via electron/main.js clipboard:write-image), pra colar (Ctrl+V) fora
  // do app. Enquanto areaSelecting=true, handleMouseDown/Move/Up abaixo
  // desviam pra seleção local em vez de controlar o mouse remoto.
  const [areaSelecting, setAreaSelecting] = useState(false)
  const [selectionRect, setSelectionRect] = useState(null) // {x0,y0,x1,y1} em px CSS, relativos ao canvas
  const [areaCopyFeedback, setAreaCopyFeedback] = useState(null) // null | 'copied' | 'error'
  const selectionDraggingRef = useRef(false)
  const areaCopyFeedbackTimeoutRef = useRef(null)

  // Limpa o timeout do feedback ("Área copiada ✓"/"Falha...") se a janela
  // fechar antes dele disparar sozinho -- achado 🟡 do code-reviewer
  // (03/12/2026): sem isso, setState rodava num componente já desmontado.
  useEffect(() => {
    return () => clearTimeout(areaCopyFeedbackTimeoutRef.current)
  }, [])

  sessionRef.current = session
  recordingSecsRef.current = recordingSecs

  // Navegador de arquivos dual-pane (FileBrowserModal) -- substitui os
  // campos de caminho digitado. localListing/remoteListing são o estado
  // {path, entries}|{path, error} de cada painel, alimentados pelas
  // respostas de list-local-dir (IPC)/list-remote-dir (WS).
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false)
  // fileBrowserOpenRef: lido DENTRO dos listeners globais de teclado
  // (onKeyDown/onKeyUp/winkeyhook, abaixo) pra suspender o encaminhamento
  // pro remoto enquanto o FileBrowserModal (overlay local, cobre a tela
  // inteira) está aberto -- mesmo padrão de statusRef/sessionRef acima.
  // Achado real (14/11/2026, ao vivo numa loja de verdade): sem isso, Ctrl+V
  // digitado no campo de caminho do modal era interceptado pelo bloco de
  // Ctrl+V abaixo (preventDefault + paste no clipboard REMOTO) em vez de
  // colar no campo LOCAL, e toda tecla comum digitada no modal também era
  // injetada de verdade na máquina da loja (ex: landed no campo de login de
  // um app travado lá).
  const fileBrowserOpenRef = useRef(false)
  fileBrowserOpenRef.current = fileBrowserOpen
  const [localListing, setLocalListing] = useState(null)
  const [remoteListing, setRemoteListing] = useState(null)
  // selectedLocalFile/selectedRemoteFile: achado 🟠 do code-reviewer
  // (14/11/2026) -- viviam como useState DENTRO do FileBrowserModal, então
  // desapareciam silenciosamente em TODO desmonte/remonte (o mesmo
  // round-trip do dialog nativo remoto que o fix de localListing/
  // remoteListing acima já precisou considerar). Cenário real: operador
  // seleciona um arquivo local pra enviar, clica "📂" remoto pra escolher a
  // pasta de destino, o modal fecha/reabre, e a seleção local sumia sem
  // aviso nenhum -- só "Enviar →" voltava a ficar desabilitado, o operador
  // precisava notar e selecionar nome de novo. Subido pro PAI (aqui, junto
  // de localListing/remoteListing) pelo mesmo motivo: sobrevive ao
  // desmonte do modal.
  const [selectedLocalFile, setSelectedLocalFile] = useState(null)
  const [selectedRemoteFile, setSelectedRemoteFile] = useState(null)
  // preserveListingOnReopenRef: achado 🟡 do code-reviewer -- usar "já
  // existe uma listagem" (nullness) como proxy pra "este remonte é o
  // round-trip do dialog remoto, não abrir manual" tinha 2 problemas: (1)
  // reabrir MANUALMENTE pelo botão "📁 Transferir arquivo..." da toolbar
  // depois de fechar com "Fechar" passava a também resumir a última pasta
  // em vez de voltar ao default -- mudança de comportamento não pedida; (2)
  // requestLocalDir/requestRemoteDir são assíncronos, então numa rede
  // lenta o fetch do 1º open podia ainda não ter respondido (listing ainda
  // null) quando o round-trip do picker terminasse, disparando um
  // requestRemoteDir('') extra que corre contra a navegação pro caminho
  // ESCOLHIDO já em voo -- reintroduzindo o bug original dependendo de qual
  // responde por último. Sinalização explícita (este ref, setado só nos
  // caminhos que precisam preservar) elimina os dois problemas de uma vez.
  const preserveListingOnReopenRef = useRef(false)
  // openFileBrowser: achado 🟡 do code-reviewer -- antes cada call site que
  // ABRE o modal setava preserveListingOnReopenRef E chamava
  // setFileBrowserOpen(true) por conta própria, sem nenhuma garantia de
  // ficarem sempre juntos -- esse mesmo padrão espalhado (responsabilidade
  // duplicada por call site) é a mesma classe de risco que deixou passar o
  // achado 🟠 de handleRemoteFolderPickResult (navegar sem limpar a seleção
  // remota antiga, abaixo). Único lugar que abre o modal de verdade.
  const openFileBrowser = useCallback((preserve) => {
    preserveListingOnReopenRef.current = preserve
    setFileBrowserOpen(true)
  }, [])
  // browsingRemote: true entre o clique no "📂" do painel remoto e a
  // resposta do dialog nativo (ver handleBrowseRemote/
  // handleRemoteFolderPickResult abaixo) -- desabilita o botão nesse
  // meio-tempo (o dialog já está aberto na tela remota, um 2º clique só
  // confundiria, abrindo outro dialog por cima).
  const [browsingRemote, setBrowsingRemote] = useState(false)
  const [fileTransferProgress, setFileTransferProgress] = useState(null) // {bytesReceived, bytesTotal} | 'error: ...' | 'done-upload' | 'done-download' | 'baixando pro seu computador...' | 'copiando arquivo da loja...' | 'pronto pra colar (Ctrl+V) ✓' (+ sufixo opcional "(+N não copiado(s))") | null
  // Guarda se já existe uma transferência em andamento — tanto o upload pro
  // Blob (síncrono do ponto de vista desta função) quanto o download real na
  // máquina remota (assíncrono, só termina quando handleFileTransferStatus
  // recebe file-transfer-done/-error pelo WS). transferringRef é checado
  // sincronamente (não a state, que só atualiza no próximo render) pra
  // bloquear de verdade um 2º clique/drop disparado antes do primeiro
  // terminar — sem isso, 2 transferências concorrentes compartilhariam o
  // mesmo fileTransferProgress/handleFileTransferStatus e cada WS msg
  // (progress/done/error) sobrescreveria o estado da outra, além de
  // disparar 2 uploads + 2 comandos file-transfer sem necessidade
  // (achado 🟠 do code-reviewer).
  const transferringRef = useRef(false)
  const [isTransferring, setIsTransferring] = useState(false)
  // pendingDownloadRef: SAS de leitura do blob + pasta local de destino
  // (direção remoto->operador), guardados entre o pedido inicial
  // (getFileDownloadUrl) e o momento em que o companion avisa
  // 'file-download-done' -- só então o Electron baixa de fato
  // (window.electronAPI.downloadFile), ver sendRemoteFileToLocal. targetDir
  // é a pasta do PAINEL LOCAL no momento do clique "← Baixar" -- sem isso,
  // o arquivo sempre cairia na pasta Downloads fixa, ignorando a pasta que
  // o operador escolheu navegando no navegador de arquivos.
  const pendingDownloadRef = useRef(null) // {url, targetDir} | null
  // pendingClipboardDownloadRef: espelho de pendingDownloadRef, mas pro
  // fluxo "Ctrl+C na loja -> aparece pronto pro Ctrl+V local" (ver
  // handleCtrlCFromRemote/handleClipboardFileResult abaixo) -- os dois
  // nunca ficam preenchidos ao mesmo tempo (transferringRef serializa toda
  // transferência, só 1 por vez); handleFileTransferStatus olha qual dos
  // dois está preenchido pra decidir qual branch seguir no mesmo evento
  // 'file-download-done' (o companion não sabe/não precisa saber qual dos
  // 2 fluxos locais pediu o download).
  const pendingClipboardDownloadRef = useRef(null) // {fileName} | null
  // pendingClipboardDownloadUrlRef: URL do download (pra pasta Downloads,
  // via window.electronAPI.downloadFile) este componente está esperando
  // terminar DE VERDADE (onDownloadDone, abaixo) antes de escrever no
  // clipboard local -- filtra o evento certo em meio a qualquer outro
  // download concorrente de OUTRA feature (DANFE, relatório etc.).
  // Correlação por URL, NÃO por filename -- bug real ao vivo (13/11/2026):
  // o blob tem prefixo UUID (blobSas.js, blobName =
  // `${randomUUID()}-${fileName}`), então o filename que o Electron
  // reporta (item.getFilename(), ver main.js) NUNCA bate com o nome limpo
  // que remotePath.split(...).pop() produz aqui -- o match por filename
  // nunca disparava, e a UI só saía do "Copiando..." pelo timeout de 30s
  // (nunca pelo sucesso de verdade). URL é a mesma string em ambas as
  // pontas, sem transformação nenhuma no meio.
  const pendingClipboardDownloadUrlRef = useRef(null)
  // downloadRemoteFileToLocalClipboardRef: downloadRemoteFileToLocalClipboard
  // só existe depois da chamada de useLiveSession (precisa de
  // sendFileDownload, devolvido por ela) mas handleClipboardFileResult
  // (passado PRA DENTRO de useLiveSession, como onClipboardFileResult)
  // precisa chamá-la -- mesmo padrão de referência cruzada já resolvido
  // neste arquivo com sessionRef/recordingSecsRef (sincronizado a cada
  // render, nunca em efeito).
  const downloadRemoteFileToLocalClipboardRef = useRef(null)
  // sendListRemoteDirRef: mesmo padrão de referência cruzada da ref acima
  // -- handleRemoteFolderPickResult (passado PRA DENTRO de useLiveSession,
  // como onRemoteFolderPickResult) precisa navegar pro caminho escolhido
  // no dialog nativo, mas sendListRemoteDir só existe DEPOIS da chamada de
  // useLiveSession.
  const sendListRemoteDirRef = useRef(null)
  // browsingRemoteTimeoutRef: rede de segurança do botão "📂" do painel
  // remoto (ver handleBrowseRemote abaixo) -- se o companion nunca
  // responder (sessão caiu, versão antiga do agent sem suporte ainda),
  // destrava o botão sozinho em vez de ficar "⏳" pra sempre.
  const browsingRemoteTimeoutRef = useRef(null)
  // ctrlCBaselineSequenceRef: número de sequência do clipboard remoto
  // capturado no INSTANTE do Ctrl+C (ver handleCtrlCFromRemote), antes do
  // Explorer da loja processar a cópia -- comparado contra o sequence que
  // vem junto da resposta de clipboard-get-file (depois do delay). Se não
  // mudou, o clipboard remoto não tem nada NOVO (Ctrl+C não pegou nada --
  // foco errado, nada selecionado) e o path devolvido é só um arquivo
  // VELHO que já estava lá -- achado 🟠 do code-reviewer: sem isso, esse
  // arquivo velho era baixado e colado em silêncio, sem o operador notar a
  // troca.
  const ctrlCBaselineSequenceRef = useRef(null)
  // ctrlCExtraFilesRef: quantos arquivos A MAIS vieram junto no Ctrl+C
  // (clipboardFileResult.extraFiles) -- guardado aqui (não um state
  // separado) pra entrar na mensagem final de sucesso (onDownloadDone,
  // abaixo), já que setFileTransferProgress troca de valor várias vezes
  // no meio do fluxo (um aviso isolado aqui seria sobrescrito na hora).
  const ctrlCExtraFilesRef = useRef(0)
  // clipboardDownloadTimeoutRef: rede de segurança do fluxo Ctrl+C -- se o
  // evento REAL 'download-done' (onDownloadDone, useEffect abaixo) nunca
  // chegar (ex: Electron reiniciou, bug futuro no path de download),
  // destrava isTransferring/transferringRef em vez de travar a UI em
  // "Copiando arquivo da loja..." pra sempre -- achado 🟠 do
  // code-reviewer, mesma classe de bug já corrigida antes pro guard de
  // electronAPI.downloadFile ausente.
  const clipboardDownloadTimeoutRef = useRef(null)
  // clipboardFileResultTimeoutRef: rede de segurança do round-trip
  // clipboard-get-file em si (ver clipboardFileResultTimeoutMs acima) --
  // diferente de clipboardDownloadTimeoutRef, que só cobre o download REAL
  // depois que já se sabe que HÁ um arquivo.
  const clipboardFileResultTimeoutRef = useRef(null)

  const handleFileTransferStatus = useCallback((msg) => {
    if (msg.type === 'file-transfer-progress' || msg.type === 'file-download-progress') {
      setFileTransferProgress({ bytesReceived: msg.bytesReceived, bytesTotal: msg.bytesTotal })
    } else if (msg.type === 'file-transfer-done') {
      setFileTransferProgress('done-upload') // "done" sozinho era ambíguo entre as 2 direções
      transferringRef.current = false
      setIsTransferring(false)
    } else if (msg.type === 'file-download-done') {
      // O companion já subiu o arquivo pro Blob -- falta só baixar pro
      // computador do operador. transferringRef/isTransferring continuam
      // true até o download local terminar (ou falhar).
      const pending = pendingDownloadRef.current
      const pendingClipboard = pendingClipboardDownloadRef.current
      pendingDownloadRef.current = null
      pendingClipboardDownloadRef.current = null
      // Mesmo guard de electronAPI.downloadFile ausente (achado 🔴 ALTO do
      // code-reviewer, ver comentário mais abaixo) -- vale pros 2 fluxos.
      if (!window.electronAPI?.downloadFile) {
        setFileTransferProgress('error: recurso de download indisponível nesta janela')
        transferringRef.current = false
        setIsTransferring(false)
        return
      }
      if (pendingClipboard) {
        // Fluxo Ctrl+C remoto->local: baixa pra Downloads (sem targetDir --
        // mesmo default de App.jsx/AlohaDANFESearch.jsx) e espera o
        // 'download-done' REAL (onDownloadDone, abaixo) pra saber o
        // savePath exato antes de escrever no clipboard -- diferente do
        // fluxo "← Baixar" abaixo, que só usa esta promise (aproximada) como
        // sinal de "concluído o bastante".
        setFileTransferProgress('copiando arquivo da loja...')
        pendingClipboardDownloadUrlRef.current = pendingClipboard.url
        // Rede de segurança: se 'download-done' (evento real, onDownloadDone)
        // nunca chegar, destrava sozinho em vez de travar a UI pra sempre.
        clearTimeout(clipboardDownloadTimeoutRef.current)
        clipboardDownloadTimeoutRef.current = setTimeout(() => {
          if (pendingClipboardDownloadUrlRef.current !== pendingClipboard.url) return // já resolveu por outro caminho
          pendingClipboardDownloadUrlRef.current = null
          setFileTransferProgress('error: tempo esgotado esperando o download terminar')
          transferringRef.current = false
          setIsTransferring(false)
        }, clipboardDownloadTimeoutMs)
        window.electronAPI.downloadFile(pendingClipboard.url).catch((err) => {
          clearTimeout(clipboardDownloadTimeoutRef.current)
          setFileTransferProgress('error: ' + (err?.message || 'falha ao copiar arquivo da loja'))
          pendingClipboardDownloadUrlRef.current = null
          transferringRef.current = false
          setIsTransferring(false)
        })
        return
      }
      setFileTransferProgress('baixando pro seu computador...')
      window.electronAPI.downloadFile(pending?.url, pending?.targetDir).then(() => {
        setFileTransferProgress('done-download')
      }).catch((err) => {
        setFileTransferProgress('error: ' + (err?.message || 'falha ao salvar o arquivo baixado'))
      }).finally(() => {
        transferringRef.current = false
        setIsTransferring(false)
      })
    } else if (msg.type === 'file-transfer-error' || msg.type === 'file-download-error') {
      setFileTransferProgress('error: ' + msg.message)
      pendingDownloadRef.current = null
      pendingClipboardDownloadRef.current = null
      transferringRef.current = false
      setIsTransferring(false)
    }
  }, [])

  // handleClipboardSequenceResult: resposta ao round-trip BASELINE (ver
  // handleCtrlCFromRemote) -- só guarda o número, não dispara nada.
  const handleClipboardSequenceResult = useCallback((msg) => {
    ctrlCBaselineSequenceRef.current = msg.sequence
  }, [])

  // handleClipboardFileResult: resposta a sendClipboardGetFile (ver
  // handleCtrlCFromRemote abaixo) -- path vazio significa "nada de arquivo
  // no clipboard remoto agora" (o operador copiou texto, ou nada ainda),
  // silencioso, não é erro. message preenchido é falha real do Win32 do
  // lado da loja. sequence igual ao baseline capturado no instante do
  // Ctrl+C significa "o clipboard remoto não mudou" -- o path devolvido é
  // só um arquivo VELHO que já estava lá antes, não o que o operador
  // acabou de tentar copiar -- ignora (achado 🟠 do code-reviewer).
  // extraFiles > 0 avisa que o operador copiou mais de 1 arquivo (só o 1º
  // é baixado) -- achado 🟡 do code-reviewer, antes os extras sumiam sem
  // aviso nenhum.
  const handleClipboardFileResult = useCallback((msg) => {
    clearTimeout(clipboardFileResultTimeoutRef.current)
    if (msg.message) {
      setFileTransferProgress('error: ' + msg.message)
      return
    }
    if (!msg.path) return
    if (ctrlCBaselineSequenceRef.current != null && msg.sequence === ctrlCBaselineSequenceRef.current) return
    ctrlCExtraFilesRef.current = msg.extraFiles || 0
    downloadRemoteFileToLocalClipboardRef.current?.(msg.path)
  }, [])

  // handleRemoteDirListing alimenta o painel REMOTO do navegador de
  // arquivos (remote-dir-listing/-error, ver useLiveSession.js) --
  // extraída de handleFileTransferStatus porque é um protocolo diferente
  // (não é progresso/fim de transferência).
  const handleRemoteDirListing = useCallback((msg) => {
    if (msg.type === 'remote-dir-error') {
      setRemoteListing({ path: msg.path, error: msg.message })
      return
    }
    setRemoteListing({ path: msg.path, entries: msg.entries || [] })
  }, [])

  // recoverFromBrowseRemote: achado 🟡 do code-reviewer -- extrai a
  // sequência repetida "desarma o timeout pendente + destrava a UI +
  // reabre o modal" que handleRemoteFolderPickResult/handleBrowseRemote
  // (timeout)/o novo watcher de desconexão abaixo precisavam das 3.
  // errorMessage null/undefined (resposta "picked"/"cancelled" de
  // verdade) não escreve nada em remoteListing -- só os caminhos que
  // "desistem" de esperar (erro real, timeout, conexão caiu) mostram
  // mensagem. Não mexe em abandonBrowseRemoteFolder -- cada call site
  // decide se precisa invalidar a correlação (só quem desiste SEM uma
  // resposta real combinando precisa, ver comentários nos call sites).
  const recoverFromBrowseRemote = useCallback((errorMessage) => {
    if (browsingRemoteTimeoutRef.current) {
      clearTimeout(browsingRemoteTimeoutRef.current)
      browsingRemoteTimeoutRef.current = null
    }
    setBrowsingRemote(false)
    // openFileBrowser(true): todo reabrir depois do round-trip do dialog
    // remoto passa por aqui (picked/cancelled/error/timeout/watcher de
    // desconexão) -- preserva a listagem (ver preserveListing em
    // FileBrowserModal.jsx), diferente de abrir manualmente pela toolbar
    // (openFileBrowser(false), abaixo).
    openFileBrowser(true)
    if (errorMessage) {
      setRemoteListing((prev) => ({ path: prev?.path || '', error: errorMessage }))
    }
  }, [openFileBrowser])

  // handleRemoteFolderPickResult: resposta a browse-remote-folder (dialog
  // nativo "Procurar pasta" aberto NA TELA remota, ver
  // agent/folderpicker_windows.go). Acontece DEPOIS do FileBrowserModal já
  // ter sido escondido por handleBrowseRemote (ver comentário lá pro
  // motivo) -- recoverFromBrowseRemote sempre REABRE o modal, senão o
  // operador ficaria preso olhando o vídeo normal da sessão sem nenhum
  // jeito de ver o resultado nem voltar pro navegador de arquivos
  // sozinho. "picked" navega pro caminho escolhido (mesmo mecanismo de
  // qualquer navegação do painel remoto, via sendListRemoteDirRef),
  // "cancelled" não faz nada além de reabrir (operador desistiu do
  // dialog, fica onde já estava -- mesmo comportamento do "📂" local),
  // "error" mostra DENTRO do painel remoto. Nunca chama
  // abandonBrowseRemoteFolder -- esta É a resposta real, o hook
  // (useLiveSession.js) já validou o requestId sozinho antes de chamar
  // este callback.
  const handleRemoteFolderPickResult = useCallback((msg) => {
    if (msg.type === 'remote-folder-pick-error') {
      recoverFromBrowseRemote(msg.message || 'falha ao abrir o seletor de pasta remoto')
      return
    }
    recoverFromBrowseRemote(null)
    if (msg.type === 'remote-folder-picked') {
      // setSelectedRemoteFile(null): achado 🟠 do code-reviewer -- este é
      // o único caminho de navegação do painel remoto que NÃO passava por
      // goRemoteTo (FileBrowserModal.jsx), o único lugar que já limpa a
      // seleção antes de navegar (mesmo motivo de goUpRemote/
      // navigateRemote/Enter no campo: "← Baixar" só checa a STRING
      // selecionada, não se ela existe na listagem atual). Com
      // selectedRemoteFile agora sobrevivendo ao desmonte do modal (o
      // propósito deste fix), uma seleção remota feita ANTES de clicar
      // "📂" ficava pendente -- se a pasta escolhida no dialog nativo
      // tivesse um arquivo de MESMO NOME, "← Baixar" chegava habilitado
      // sem o operador ter clicado em nada na listagem nova, baixando o
      // arquivo da pasta ERRADA em silêncio.
      setSelectedRemoteFile(null)
      sendListRemoteDirRef.current?.(msg.path)
    }
  }, [recoverFromBrowseRemote])

  // ── Reconexão persistente através de reboot (status 'waiting-for-machine') ──
  // Achado 17/11/2026 (ver project_delirio_acesso_remoto_session_zero na
  // memória): a Zamak acompanha a máquina reiniciando na MESMA janela, sem
  // nunca mostrar erro -- nosso Dashboard desistia de vez ("Conexão
  // perdida") em qualquer queda terminal, inclusive reboot, exigindo fechar
  // e abrir a janela na mão. pendingAutoReconnectRef sinaliza pro efeito
  // logo abaixo do useLiveSession (watch em `session`) chamar reconnect()
  // assim que a sessão NOVA (sessionId/token) já estiver nas props do
  // hook -- precisa de 2 passos separados porque setSession() só reflete
  // na próxima render, e reconnect() só deve usar o `connect` do hook já
  // fechado sobre os valores novos.
  const pendingAutoReconnectRef = useRef(false)
  // currentWaitingTokenRef: cada chamada de startWaitingForMachinePoll cria
  // seu PRÓPRIO token (objeto novo); um poll/await só continua agindo
  // enquanto este ref ainda apontar pra ELE especificamente -- invalidado
  // na hora (sem depender de timing de cleanup de efeito) por uma chamada
  // NOVA (2 quedas em sequência) ou pelo desmonte do componente. Achado 🟠
  // do code-reviewer: a versão anterior usava 1 ref booleano único
  // compartilhado entre chamadas sucessivas, que deixava uma corrida real
  // entre a chamada ANTIGA (ainda em voo num await) terminando DEPOIS da
  // NOVA já ter resetado o guard pra "ativo" de novo.
  const currentWaitingTokenRef = useRef(null)

  // startWaitingForMachinePoll é chamado IMPERATIVAMENTE direto de
  // handleStatusChange, nunca via useEffect reagindo ao VALOR de `status`
  // -- achado 🔴 CRÍTICO do code-reviewer: um useEffect com dep [status]
  // só reexecuta quando o valor MUDA. Se a sessão nova obtida aqui caducar
  // de novo com outro código retry-eligible antes de conectar (bem
  // plausível logo após um boot, com a rede da loja ainda instabilizando),
  // o status iria 'waiting-for-machine' -> 'waiting-for-machine' de novo
  // (mesmo valor) e o efeito NUNCA rodaria uma 2ª vez -- a janela ficaria
  // travada pra sempre em "Aguardando a máquina voltar...", exatamente o
  // modo de falha (fechar+reabrir na mão) que esta feature existe pra
  // eliminar. Chamar direto do callback, sempre, não depende de diff de
  // valor do React.
  const startWaitingForMachinePoll = useCallback(() => {
    const token = {}
    currentWaitingTokenRef.current = token
    const deadline = Date.now() + waitingForMachineTimeoutMs

    async function poll() {
      if (currentWaitingTokenRef.current !== token) return
      if (Date.now() > deadline) {
        setStatus('error')
        return
      }
      try {
        const machine = await api.getMachine(sessionRef.current.machineId)
        if (currentWaitingTokenRef.current !== token) return
        if (machine.status === 'online') {
          if (reopensWithoutAnswerRef.current >= maxReopensWithoutAnswer) {
            setMachineSilent(true)
            setStatus('error')
            return
          }
          const resp = await api.live.start(sessionRef.current.machineId, sessionRef.current.mode)
          if (currentWaitingTokenRef.current !== token) return
          reopensWithoutAnswerRef.current += 1
          pendingAutoReconnectRef.current = true
          setSession((s) => ({ ...s, sessionId: resp.sessionId, dashboardToken: resp.dashboardToken, mode: resp.mode }))
          return // achou e já disparou a sessão nova -- não agenda mais poll
        }
      } catch {
        // falha transitória de rede/API durante o poll -- ignora e tenta
        // de novo no próximo tick, só o teto acima decide quando desistir.
      }
      if (currentWaitingTokenRef.current === token) {
        setTimeout(poll, waitingForMachinePollMs)
      }
    }
    poll()
  }, [])

  const handleStatusChange = useCallback((newStatus) => {
    setStatus(newStatus)
    if (newStatus === 'waiting-for-machine') startWaitingForMachinePoll()
  }, [startWaitingForMachinePoll])

  // Desmontar (janela fechada pelo operador) invalida qualquer poll em
  // voo -- sem isso, um poll/api.live.start ainda em andamento poderia
  // chamar setSession num componente já desmontado (warning do React).
  useEffect(() => {
    return () => { currentWaitingTokenRef.current = null }
  }, [])

  const { sendInput, sendWebcamControl, sendWebcamKillHolder, sendMouseEvent, sendMouseWheel, sendKeyEvent, sendClipboardPaste, sendFileTransfer, sendFileDownload, sendListRemoteDir, sendBrowseRemoteFolder, abandonBrowseRemoteFolder, sendClipboardGetFile, sendClipboardGetSequence, reconnect } = useLiveSession({
    serverUrl: session?.serverUrl,
    sessionId: session?.sessionId,
    dashboardToken: session?.dashboardToken,
    mode: session?.mode,
    canvasRef,
    webcamCanvasRef,
    onStatusChange: handleStatusChange,
    onFileTransferStatus: handleFileTransferStatus,
    onSessionInfo: handleSessionInfo,
    onCaptureStatus: handleCaptureStatus,
    onWebcamStatus: handleWebcamStatus,
    onMachineAnswered: handleMachineAnswered,
    onRemoteDirListing: handleRemoteDirListing,
    onClipboardFileResult: handleClipboardFileResult,
    onClipboardSequenceResult: handleClipboardSequenceResult,
    onRemoteFolderPickResult: handleRemoteFolderPickResult,
  })
  sendListRemoteDirRef.current = sendListRemoteDir

  // 2º passo da reconexão persistente (ver startWaitingForMachinePoll
  // acima): setSession() só reflete nas props do useLiveSession na
  // PRÓXIMA render -- este efeito, disparado por essa mudança de
  // `session`, chama reconnect() só então, garantindo que o `connect`
  // interno do hook já está fechado sobre o sessionId/dashboardToken
  // NOVOS (não os antigos, que foram o motivo do 'waiting-for-machine').
  useEffect(() => {
    if (!pendingAutoReconnectRef.current) return
    pendingAutoReconnectRef.current = false
    reconnect()
  }, [session, reconnect])

  // requestLocalDir (painel esquerdo, FileBrowserModal) -- list-local-dir é
  // puro IPC (Electron, sem round-trip de rede), por isso não passa pelo
  // WS/companion feito o remoto.
  const requestLocalDir = useCallback((dirPath) => {
    window.electronAPI?.listLocalDir(dirPath).then((result) => {
      setLocalListing(result)
    }).catch((err) => {
      setLocalListing({ path: dirPath, error: err?.message || 'falha ao listar pasta local' })
    })
  }, [])

  // handleBrowseRemote (painel direito, FileBrowserModal, botão "📂") --
  // dispara o dialog nativo "Procurar pasta" NA TELA remota, equivalente
  // de verdade ao "📂 Procurar pasta..." do painel local (pedido do André,
  // 14/11/2026 -- o botão remoto antes só focava o campo de texto, "sem
  // função" de verdade).
  //
  // setFileBrowserOpen(false): achado real AO VIVO (14/11/2026, mesmo dia
  // -- André testou com o fix de foreground do agent/v1.9.9 já publicado)
  // -- o dialog nativo passou a abrir e FICAR VISÍVEL de verdade no vídeo
  // da sessão (confirmado por print), mas o operador nunca via, porque o
  // PRÓPRIO FileBrowserModal (overlay local, position:fixed/inset:0/
  // zIndex:1000) cobre a tela inteira ENQUANTO ESTÁ ABERTO -- inclusive o
  // canvas de vídeo por baixo dele. Fechar o modal aqui expõe o vídeo de
  // verdade (e fileBrowserOpenRef, lido pelo onKeyDown/onKeyUp/
  // onWinKeyCombo/handleDrop acima, já libera o encaminhamento normal de
  // mouse/teclado assim que fileBrowserOpen vira false -- o operador passa
  // a controlar o dialog remoto exatamente como qualquer outra interação
  // normal da sessão ao vivo, sem precisar de nenhum canal novo).
  // handleRemoteFolderPickResult SEMPRE reabre o modal quando a resposta
  // chegar (picked/cancelled/error) -- ver comentário lá.
  //
  // browsingRemoteTimeoutMs: escolher pasta é ação humana, pode demorar
  // bastante -- generoso de propósito, só existe pra não deixar o
  // operador preso olhando o vídeo normal pra sempre se o companion nunca
  // responder (sessão caiu, agent antigo sem suporte ao comando ainda).
  const browsingRemoteTimeoutMs = 2 * 60 * 1000
  const handleBrowseRemote = useCallback(() => {
    // status !== 'connected': achado 🟡 do code-reviewer -- depois do
    // watcher de status==='error' acima reabrir o modal numa sessão
    // morta (nunca reconecta, ver comentário lá), o botão "📂" remoto
    // ficava clicável de novo; clicar fechava o modal, mandava
    // sendBrowseRemoteFolder (no-op silencioso, WS fechado) e o mesmo
    // watcher disparava de novo no commit seguinte, fechando+reabrindo
    // o modal num flicker instantâneo e repetível a cada clique.
    if (browsingRemote || status !== 'connected') return
    setBrowsingRemote(true)
    setFileBrowserOpen(false)
    sendBrowseRemoteFolder()
    browsingRemoteTimeoutRef.current = setTimeout(() => {
      // abandonBrowseRemoteFolder: achado 🟠 do code-reviewer -- sem isso,
      // uma resposta REAL chegando bem depois do timeout (operador demorou
      // mais de 2min escolhendo a pasta) ainda bateria o requestId e
      // navegaria o painel remoto sozinho, bem depois do operador já ter
      // visto "não respondeu a tempo".
      abandonBrowseRemoteFolder()
      recoverFromBrowseRemote('seletor de pasta remoto não respondeu a tempo')
    }, browsingRemoteTimeoutMs)
  }, [browsingRemote, status, sendBrowseRemoteFolder, abandonBrowseRemoteFolder, recoverFromBrowseRemote])

  // Desarma o timeout acima se a janela fechar/desmontar no meio da
  // espera -- mesma cautela de releaseAllHeldKeys/stopRecordingIfActive
  // (outros efeitos deste arquivo que limpam timers pendentes no cleanup).
  useEffect(() => {
    return () => {
      if (browsingRemoteTimeoutRef.current) clearTimeout(browsingRemoteTimeoutRef.current)
    }
  }, [])

  // Achado 🟠 do code-reviewer: browsingRemote só era liberado pela
  // resposta real OU pelo timeout fixo de 2min -- se a conexão caísse
  // (companion derrubado, rede da loja soltando) no meio da espera, o
  // operador ficava preso com o modal escondido e o botão desabilitado
  // até o timeout inteiro estourar, mesmo num caso em que a sessão nunca
  // mais vai voltar (só esse, não qualquer blip -- ver status==='error'
  // abaixo). Reage à MUDANÇA de status pra recuperar na hora nesse caso.
  //
  // Só status==='error' (nunca 'disconnected'/'reconnecting'): useLiveSession.js
  // só manda 'error' quando o PRÓPRIO servidor fechou de propósito com um
  // TERMINAL_CLOSE_CODE -- aí sim nenhuma resposta vai chegar nunca,
  // bail imediato é certo. 'disconnected'/'reconnecting' são blips
  // comuns (rede de loja instável) que o hook já tenta reconectar sozinho
  // com backoff -- reagir a ESSES na hora cancelaria o seletor remoto à
  // toa numa queda de 1-2s que se resolveria sozinha, pior experiência
  // que só confiar no timeout de 2min já existente pra esse caso.
  useEffect(() => {
    if (browsingRemote && status === 'error') {
      abandonBrowseRemoteFolder()
      recoverFromBrowseRemote('conexão com a sessão foi encerrada enquanto aguardava o seletor de pasta remoto')
    }
  }, [status, browsingRemote, abandonBrowseRemoteFolder, recoverFromBrowseRemote])

  // Enquanto remoteUser ainda não chegou (session-info é mandado 1x, pode
  // levar um instante ou nunca chegar — agent antigo sem essa versão), o
  // placeholder do campo de destino (abaixo, no JSX) pede pro operador
  // confirmar o caminho em vez de mostrar um default provavelmente errado.
  const defaultDestDir = remoteUser ? `C:\\Users\\${remoteUser}\\Desktop` : ''

  // sendLocalFileToRemote é o caminho ÚNICO pra transferência de arquivo —
  // o drop na janela (handleDrop), o Ctrl+V de arquivo (pasteClipboardToRemote)
  // e o botão "Enviar →" do navegador de arquivos (FileBrowserModal) terminam
  // aqui, pra não duplicar a lógica de upload+comando. destDirOverride é a
  // pasta REMOTA escolhida navegando no painel direito do navegador — sem
  // isso (drop/paste, que não passam pelo navegador), cai no default
  // (Desktop da loja).
  const sendLocalFileToRemote = useCallback(async (localPath, fileNameHint, destDirOverride) => {
    // Ignora silenciosamente um 2º clique/drop enquanto a transferência
    // anterior ainda não terminou (upload pro Blob OU download remoto) —
    // ver comentário em transferringRef acima.
    if (transferringRef.current) return
    // Sem conexão ativa (status !== 'connected'): sendFileTransfer (via
    // sendInput) faria no-op silencioso no WS fechado, e nenhum
    // file-transfer-done/-error nunca chegaria pra destravar isTransferring
    // — ficaria preso "transferindo" pra sempre. O botão já fica desabilitado
    // nesse estado, mas um arrastar-e-soltar não passa por esse disabled,
    // então a checagem tem que estar aqui, não só na UI do botão.
    if (status !== 'connected') {
      setFileTransferProgress('error: sem conexão com a sessão ao vivo')
      return
    }
    // Sem destino nenhum (nem o escolhido no navegador, nem o default —
    // remoteUser ainda não chegou via session-info): melhor recusar aqui
    // do que mandar destDir vazio pro companion (que faria MkdirAll("")
    // falhar só no lado remoto, sem o operador saber por quê).
    const destDir = destDirOverride || defaultDestDir
    if (!destDir) {
      setFileTransferProgress('error: confirme o caminho de destino antes de enviar')
      return
    }
    transferringRef.current = true
    setIsTransferring(true)
    const fileName = fileNameHint || localPath.split(/[\\/]/).pop()
    setFileTransferProgress({ bytesReceived: 0, bytesTotal: 0 })
    try {
      const fileBuffer = await window.electronAPI.readLocalFile(localPath)
      const { uploadUrl, downloadUrl } = await api.live.getFileUploadUrl(session.sessionId, fileName, fileBuffer.byteLength)
      const putRes = await fetch(uploadUrl, { method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' }, body: fileBuffer })
      if (!putRes.ok) {
        // Diagnostico temporario (11/11/2026): mensagem generica nao dava pra
        // saber POR QUE o Azure recusou (CORS? SAS expirada/invalida? 403?) --
        // inclui status + corpo da resposta (Azure devolve XML com
        // <Code>/<Message> explicando o motivo real).
        const bodyText = await putRes.text().catch(() => '(sem corpo)')
        setFileTransferProgress(`error: falha ao subir pro Blob (HTTP ${putRes.status}): ${bodyText.slice(0, 300)}`)
        transferringRef.current = false
        setIsTransferring(false)
        return
      }
      sendFileTransfer(downloadUrl, fileName, destDir)
      // transferringRef/isTransferring continuam true daqui até
      // handleFileTransferStatus receber file-transfer-done/-error — o
      // upload pro Blob terminou aqui, mas o download na máquina remota
      // ainda está em andamento nesse ponto.
    } catch (err) {
      // err?.message, não err.message: uma rejeição sem Error de verdade
      // (ex: IPC rejeitando com algo não padronizado) lançaria TypeError
      // aqui dentro, sem handler, travando isTransferring=true pra sempre —
      // mesmo padrão de bug já corrigido em stopRecordingIfActive/
      // onCleanupAndClose neste mesmo arquivo (achado 🟠 do code-reviewer).
      setFileTransferProgress('error: ' + (err?.message || 'falha ao enviar arquivo'))
      transferringRef.current = false
      setIsTransferring(false)
    }
  }, [session, defaultDestDir, sendFileTransfer, status])

  // sendRemoteFileToLocal: direção contrária de sendLocalFileToRemote --
  // pede ao servidor o par de SAS (upload+download pro mesmo blob, mesma
  // API que a outra direção, só rota diferente), manda o companion ler
  // remotePath e subir pro Blob, e guarda downloadUrl+targetLocalDir pra
  // usar quando ele terminar (handleFileTransferStatus, 'file-download-done').
  // targetLocalDir é a pasta do PAINEL LOCAL no navegador de arquivos no
  // momento do clique "← Baixar" -- sem isso, o arquivo sempre cairia na
  // pasta Downloads fixa, ignorando a pasta escolhida navegando.
  const sendRemoteFileToLocal = useCallback(async (remotePath, targetLocalDir) => {
    if (transferringRef.current) return
    if (status !== 'connected') {
      setFileTransferProgress('error: sem conexão com a sessão ao vivo')
      return
    }
    if (!remotePath) return
    transferringRef.current = true
    setIsTransferring(true)
    const fileName = remotePath.split(/[\\/]/).pop()
    setFileTransferProgress({ bytesReceived: 0, bytesTotal: 0 })
    try {
      const { uploadUrl, downloadUrl } = await api.live.getFileDownloadUrl(session.sessionId, fileName)
      pendingDownloadRef.current = { url: downloadUrl, targetDir: targetLocalDir }
      sendFileDownload(remotePath, uploadUrl)
      // transferringRef/isTransferring continuam true daqui até
      // handleFileTransferStatus receber file-download-done/-error -- o
      // pedido de SAS terminou aqui, mas o upload do companion pro Blob
      // (e depois o download local, via downloadFile) ainda estão por vir.
    } catch (err) {
      setFileTransferProgress('error: ' + (err?.message || 'falha ao iniciar o download'))
      pendingDownloadRef.current = null
      transferringRef.current = false
      setIsTransferring(false)
    }
  }, [session, status, sendFileDownload])

  // downloadRemoteFileToLocalClipboard: fluxo Ctrl+C remoto->local (ver
  // handleCtrlCFromRemote abaixo) -- espelho de sendRemoteFileToLocal, só
  // que baixa pra Downloads (sem pasta escolhida, não passa pelo navegador
  // dual-pane) -- handleFileTransferStatus decide, ao ver
  // pendingClipboardDownloadRef preenchida, que o 'file-download-done' é
  // deste fluxo, não do "← Baixar" (fileName guardado só pro pedido de SAS
  // -- a correlação do download REAL é por url, ver pendingClipboardDownloadUrlRef).
  const downloadRemoteFileToLocalClipboard = useCallback(async (remotePath) => {
    if (transferringRef.current) return
    if (status !== 'connected') return
    transferringRef.current = true
    setIsTransferring(true)
    const fileName = remotePath.split(/[\\/]/).pop()
    setFileTransferProgress({ bytesReceived: 0, bytesTotal: 0 })
    try {
      const { uploadUrl, downloadUrl } = await api.live.getFileDownloadUrl(session.sessionId, fileName)
      pendingClipboardDownloadRef.current = { url: downloadUrl, fileName }
      sendFileDownload(remotePath, uploadUrl)
      // transferringRef/isTransferring continuam true daqui até o
      // clipboard local ser escrito com sucesso (ou falhar) -- ver
      // handleFileTransferStatus ('file-download-done') e o useEffect de
      // onDownloadDone mais abaixo.
    } catch (err) {
      setFileTransferProgress('error: ' + (err?.message || 'falha ao copiar arquivo da loja'))
      pendingClipboardDownloadRef.current = null
      transferringRef.current = false
      setIsTransferring(false)
    }
  }, [session, status, sendFileDownload])
  downloadRemoteFileToLocalClipboardRef.current = downloadRemoteFileToLocalClipboard

  // handleCtrlCFromRemote: Ctrl+C dentro da sessão (mode normal) já vai
  // pro Windows da loja normalmente (nunca interceptado, ao contrário do
  // Ctrl+V -- ver onKeyDown abaixo) -- isto só acrescenta um efeito
  // colateral: espera um instante (o Explorer da loja processar a cópia,
  // local lá, não atravessa rede) e pergunta ao companion o que ficou no
  // clipboard REMOTO. Se for um arquivo, baixa sozinho e deixa pronto pro
  // operador colar (Ctrl+V) em QUALQUER app local -- espelho exato de
  // pasteClipboardToRemote (abaixo), só na direção contrária.
  const handleCtrlCFromRemote = useCallback(() => {
    if (transferringRef.current) return
    // Limpa qualquer mensagem VELHA (de um Ctrl+C anterior ou do botão
    // manual "Transferir arquivo") antes de começar esta tentativa --
    // fileTransferProgress nunca era resetado pra null em nenhum outro
    // lugar do fluxo, então um "Arquivo enviado ✓" de minutos atrás ficava
    // na tela pra sempre, fácil de confundir com o resultado do Ctrl+C
    // ATUAL quando este não encontra nenhum arquivo novo (achado
    // 03/12/2026, André: "aparece que foi enviado, mas não foi").
    setFileTransferProgress(null)
    // Baseline ANTES do delay -- captura o sequence do clipboard remoto
    // no instante do Ctrl+C, antes do Explorer da loja processar a cópia
    // (ver handleClipboardSequenceResult/handleClipboardFileResult).
    sendClipboardGetSequence()
    setTimeout(() => {
      if (transferringRef.current) return // uma transferência começou nesse meio-tempo -- não empilha
      sendClipboardGetFile()
      clearTimeout(clipboardFileResultTimeoutRef.current)
      clipboardFileResultTimeoutRef.current = setTimeout(() => {
        setFileTransferProgress('error: sem resposta ao copiar (agent desatualizado ou conexão instável) -- copie o arquivo de novo')
      }, clipboardFileResultTimeoutMs)
    }, ctrlCRemoteClipboardDelayMs)
  }, [sendClipboardGetSequence, sendClipboardGetFile])

  // handleDrop só repassa pra sendLocalFileToRemote (mesma lógica do
  // botão) — o guard de mode aqui é a ÚNICA barreira contra um drop em
  // Shadow virar comando: o onDrop/onDragOver no JSX abaixo está no
  // elemento raiz sempre renderizado, sem condicional por mode, então é
  // este `if` dentro da função que decide, não o wrapper.
  //
  // file.path no objeto File arrastado foi REMOVIDO a partir do Electron
  // 32 (breaking change oficial) — webUtils.getPathForFile (exposto via
  // preload.js) é a ponte suportada pra pegar o caminho local real.
  const handleDrop = useCallback(async (e) => {
    e.preventDefault()
    // FileBrowserModal aberto: achado 🟠 do code-reviewer (14/11/2026) --
    // o modal é filho desta mesma div dropzone (ver JSX abaixo), então um
    // drop sobre ele borbulha e cairia aqui mesmo assim, subindo um
    // arquivo de verdade pra defaultDestDir (Desktop da LOJA) ignorando a
    // pasta navegada no painel remoto -- mesma classe de vazamento que o
    // guard de teclado (fileBrowserOpenRef) já corrige pra onKeyDown/
    // onKeyUp/onWinKeyCombo.
    if (fileBrowserOpenRef.current) return
    if (session?.mode !== 'normal') return
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    // getPathForFile tem seu próprio try/catch (não o try/catch de
    // sendLocalFileToRemote, que só começa DEPOIS desta linha) — sem isso,
    // uma rejeição aqui vira unhandled rejection silenciosa, mesma classe
    // de bug já corrigida antes neste arquivo (stopRecordingIfActive,
    // onCleanupAndClose).
    try {
      const localPath = await window.electronAPI.getPathForFile(file)
      sendLocalFileToRemote(localPath, file.name)
    } catch (err) {
      setFileTransferProgress('error: ' + (err?.message || 'falha ao resolver o arquivo arrastado'))
    }
  }, [session, sendLocalFileToRemote])

  // dropEffect: achado real (13/11/2026) — preventDefault() sozinho no
  // dragover é o suficiente pra um drag INTERNO da própria página HTML5,
  // mas um arquivo real vindo do Explorer é um drag OLE do próprio Windows,
  // que o Chromium embute via IDropTarget nativo: sem setar dropEffect
  // explicitamente aqui, ele fica 'none' (default), e o Windows trata isso
  // como "não pode soltar aqui" NO NÍVEL DO SO -- o cursor mostra o ícone
  // de bloqueio sobre a janela inteira (não só o canvas) e o 'drop' nunca
  // chega a disparar, mesmo com preventDefault(). André relatou exatamente
  // isso ("nem consegue entrar no frame", nas duas direções) -- sintoma
  // clássico de dropEffect nunca setado, não um bug no handler de drop em
  // si (que nunca chegava a ser chamado). Só é setado quando o drag carrega
  // arquivo(s) de verdade
  // (dataTransfer.types inclui 'Files') — achado do code-reviewer: setar
  // incondicionalmente faz QUALQUER drag sobre a janela (texto selecionado,
  // imagem de outra página) mostrar o cursor de "copiar" mesmo quando o
  // handleDrop não faz nada com esse conteúdo (ele só lê
  // e.dataTransfer.files).
  // pasteClipboardToRemote resolve o Ctrl+V interceptado em onKeyDown: 3ª
  // via de transferência de arquivo (Ctrl+C no Explorer → Ctrl+V aqui,
  // mesmo caminho do botão/drag) com fallback pro paste de texto já
  // existente. Extraída do onKeyDown pra não aumentar ainda mais a
  // complexidade ciclomática dessa função (já trata vários atalhos/teclas)
  // — achado do code-reviewer. transferringRef.current também é checado
  // AQUI, antes de sequer ler o clipboard: sendLocalFileToRemote já tem
  // essa guarda no início de si mesma, mas só depois do round-trip IPC de
  // readClipboardFilePath -- dois Ctrl+V físicos rápidos disparariam 2
  // leituras de clipboard concorrentes antes da 1ª guarda interna rodar,
  // arriscando 2 uploads do mesmo arquivo (achado 🟠 do code-reviewer).
  const pasteClipboardToRemote = useCallback(() => {
    if (transferringRef.current) return
    window.electronAPI?.readClipboardFilePath().then((filePath) => {
      if (filePath) {
        sendLocalFileToRemote(filePath).catch((err) => {
          console.error('Falha ao enviar arquivo colado pra sessão remota:', err)
        })
        return
      }
      // Sem arquivo no clipboard local -- vai colar TEXTO (ramo abaixo), que
      // não mexe em fileTransferProgress. Mesmo achado do handleCtrlCFromRemote
      // (ver comentário lá): sem este reset, uma mensagem "Arquivo enviado ✓"
      // de um teste anterior fica na tela achando que é deste Ctrl+V.
      setFileTransferProgress(null)
      window.electronAPI?.readClipboardText().then((text) => {
        if (!text) return
        sendClipboardPaste(text)
        // injectClipboardPaste solta Ctrl no remoto ao final da sequência
        // sintética — se o operador ainda está segurando Ctrl fisicamente
        // (comum: Ctrl+V é 2 teclas, Ctrl já desceu antes), reafirma o
        // keydown pra não dessincronizar o estado local/remoto.
        if (heldKeysRef.current.has(VK_CONTROL)) sendKeyEvent('keydown', VK_CONTROL)
      }).catch((err) => {
        console.error('Falha ao ler clipboard local pra colar na sessão remota:', err)
      })
    }).catch((err) => {
      console.error('Falha ao checar arquivo no clipboard local:', err)
    })
  }, [sendLocalFileToRemote, sendClipboardPaste, sendKeyEvent])

  const acceptFileDrag = useCallback((e) => {
    e.preventDefault()
    if (e.dataTransfer.types?.includes('Files')) {
      e.dataTransfer.dropEffect = 'copy'
    }
  }, [])

  // Completa o fluxo Ctrl+C remoto->local: 'download-done' é o evento REAL
  // (savePath exato, ao contrário da promise aproximada de downloadFile()
  // usada no "← Baixar") -- filtra pela URL que downloadRemoteFileToLocalClipboard
  // guardou (pendingClipboardDownloadUrlRef), ignorando qualquer OUTRO
  // download concorrente desta janela (DANFE, relatório etc.). Por URL, NÃO
  // por filename -- bug real ao vivo (13/11/2026): o blob tem prefixo UUID
  // (blobSas.js), então item.getFilename() nunca batia com o nome limpo
  // esperado aqui, e o fluxo só saía pelo timeout de 30s, nunca pelo
  // sucesso de verdade (ver pendingClipboardDownloadUrlRef acima). Fica
  // montado a sessão inteira (nunca "unsubscribe uma vez só") porque
  // Ctrl+C pode acontecer várias vezes.
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onDownloadDone(({ state, savePath, url }) => {
      if (url !== pendingClipboardDownloadUrlRef.current) return
      pendingClipboardDownloadUrlRef.current = null
      clearTimeout(clipboardDownloadTimeoutRef.current) // chegou de verdade -- cancela a rede de segurança
      if (state !== 'completed') {
        setFileTransferProgress('error: falha ao salvar o arquivo copiado')
        transferringRef.current = false
        setIsTransferring(false)
        return
      }
      if (!window.electronAPI?.writeFileToClipboard) {
        setFileTransferProgress('error: recurso de clipboard indisponível nesta janela')
        transferringRef.current = false
        setIsTransferring(false)
        return
      }
      window.electronAPI.writeFileToClipboard(savePath).then(() => {
        // extraFiles (ver handleClipboardFileResult) entra na mensagem
        // final -- é só aqui que ela aparece pro operador, já que
        // fileTransferProgress troca de valor várias vezes no meio do
        // fluxo.
        const extra = ctrlCExtraFilesRef.current
        ctrlCExtraFilesRef.current = 0
        setFileTransferProgress(extra > 0 ? `pronto pra colar (Ctrl+V) ✓ (+${extra} não copiado${extra > 1 ? 's' : ''})` : 'pronto pra colar (Ctrl+V) ✓')
      }).catch((err) => {
        setFileTransferProgress('error: ' + (err?.message || 'falha ao copiar pro clipboard'))
      }).finally(() => {
        transferringRef.current = false
        setIsTransferring(false)
      })
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onLiveSessionInit((data) => setSession(data))
    return unsubscribe
  }, [])

  // Cada BrowserWindow é um processo/renderer separado, com sua PRÓPRIA
  // instância do módulo api.js (serverUrl/adminSecret começam vazios aqui,
  // mesmo que já configurados na janela principal) — achado em produção:
  // "Encerrar sessão" sempre dava 401 (X-Admin-Secret inválido), mesmo
  // logo depois de "Shadow"/"Normal" terem funcionado (esses passam pelo
  // MachineCard, na janela PRINCIPAL, cujo api.js está configurado).
  // Carrega a mesma config.json que a janela principal usa, pra esta
  // janela também mandar o header certo em api.live.stop.
  useEffect(() => {
    window.electronAPI?.getConfig().then((cfg) => {
      if (cfg?.serverUrl) setServerUrl(cfg.serverUrl)
      if (cfg?.adminSecret) setAdminSecret(cfg.adminSecret)
    }).catch(() => {})
  }, [])

  // O BrowserWindow nasce com title: 'Delirio Manager — Sessão ao vivo'
  // (main.js), mas o Electron sobrescreve o título da janela com
  // document.title assim que a página termina de carregar — como esta
  // janela carrega o MESMO dist/index.html da janela principal
  // (<title>Delirio Manager</title>), o título visível virava só "Delirio
  // Manager", sem distinguir das outras janelas abertas.
  useEffect(() => {
    document.title = 'Delirio Manager — Sessão ao vivo'
  }, [])

  // stopRecordingIfActive/endSession leem sessionRef/recordingSecsRef (não
  // session/recordingSecs direto) pra poderem ser estáveis (sem recriar a
  // cada mudança de estado) e ainda assim ler o valor mais recente — usadas
  // dentro do listener de IPC (onCleanupAndClose), que só se inscreve 1x.
  //
  // stoppingRef guarda a fila de conversões pendentes — achado 🔴 da 5ª
  // rodada de verificação: parar a gravação manualmente (toggleRecording,
  // fire-and-forget) e fechar a janela (X) logo depois, antes da
  // conversão/dialog de salvar terminar, fazia a chamada de dentro de
  // endSession ver mediaRecorderRef.current já null (zerado sincronamente
  // pela 1ª chamada) e retornar na hora — endSession seguia pra
  // api.live.stop/cleanupDone() e fechava a janela enquanto o ffmpeg/dialog
  // da 1ª chamada ainda rodavam contra ela, perdendo a gravação em
  // silêncio.
  //
  // Checar mediaRecorderRef.current ANTES de stoppingRef.current (não o
  // contrário) é o que importa aqui — achado 🔴 da 6ª rodada de
  // verificação: checar stoppingRef primeiro faria uma 2ª gravação (B),
  // começada enquanto a conversão de uma 1ª (A) ainda está rodando, nunca
  // ser parada de verdade — stopRecordingIfActive devolveria a promise
  // velha de A sem nunca tocar em B, perdendo B em silêncio quando a
  // sessão encerrar. recorder.stop() de quem está ativo AGORA roda sempre
  // na hora (flush imediato, não espera fila); só a conversão (ffmpeg +
  // convertRecording) é encadeada atrás de qualquer conversão anterior
  // ainda pendente — nunca 2 conversões concorrentes, e a promise
  // devolvida representa "todas as paradas pendentes até aqui".
  const stopRecordingIfActive = useCallback(() => {
    const current = mediaRecorderRef.current
    if (!current) {
      return stoppingRef.current ?? Promise.resolve()
    }

    mediaRecorderRef.current = null
    clearInterval(recordingTimerRef.current)
    setRecording(false)

    const { recorder, chunks } = current
    const metadata = {
      machineId: sessionRef.current?.machineId,
      mode: sessionRef.current?.mode,
      startedAt: startedAtRef.current,
      endedAt: new Date().toISOString(),
      durationSec: recordingSecsRef.current,
    }

    const stopped = new Promise((resolve) => { recorder.onstop = resolve })
    recorder.stop()

    // convertThisRecording NUNCA pode rejeitar — é o invariante que a fila
    // em stoppingRef depende pra sempre drenar: como chainedB encadeia via
    // previous.then(convertB) (linha abaixo), uma rejeição aqui se
    // propagaria pela cadeia inteira sem handler, e qualquer conversão já
    // enfileirada atrás desta nunca rodaria — perdida em silêncio, sem
    // nem setar recordingError pra ela (achado 🟠 da 7ª rodada de
    // verificação: o try/catch cobria só convertRecording, não new
    // Blob/blob.arrayBuffer logo acima, que também podem lançar/rejeitar).
    const convertThisRecording = async () => {
      try {
        await stopped
        const blob = new Blob(chunks, { type: 'video/webm' })
        const arrayBuffer = await blob.arrayBuffer()
        await window.electronAPI.convertRecording(arrayBuffer, metadata)
      } catch (err) {
        // Falha em qualquer parte da conversão (ffmpeg) não pode travar o
        // encerramento da sessão nem a fila — sem o catch, endSession
        // nunca chegaria em api.live.stop/cleanupDone, e fechar a janela
        // pareceria simplesmente não fazer nada.
        // A gravação se perde nesse caso, mas a sessão encerra e a fila
        // continua — e o operador vê o erro (recordingError), não só um
        // console.error silencioso.
        console.error('Falha ao converter gravação:', err)
        // err?.message, não err.message: uma rejeição sem motivo (ex:
        // Promise.reject() sem argumento) faria err.message lançar
        // TypeError aqui dentro, sem handler — reintroduzindo o exato
        // bug 🟠 que este fluxo corrigiu (fila trava, próximas gravações
        // nunca convertem). Achado 🟡 da 8ª rodada de verificação.
        setRecordingError(err?.message || 'falha ao salvar a gravação')
      }
    }

    const previous = stoppingRef.current ?? Promise.resolve()
    const chained = previous.then(convertThisRecording)
    stoppingRef.current = chained
    chained.finally(() => {
      // Só limpa se nada mais recente já tiver encadeado por cima
      // enquanto esta promise rodava (outra gravação pode ter começado e
      // parado nesse meio-tempo).
      if (stoppingRef.current === chained) stoppingRef.current = null
    })

    return chained
  }, [])

  // endSession só é disparado pelo X da janela (onCleanupAndClose, via
  // main.js) — guarda defensiva contra ser chamado mais de 1 vez (ex: o
  // listener de IPC disparando de novo antes do 1º terminar) chamaria
  // api.live.stop 2x pra mesma sessão sem isso. endSessionPromiseRef
  // guarda a MESMA promise entre chamadas: quem chama primeiro faz o
  // trabalho de verdade, qualquer chamada concorrente espera essa mesma
  // promise em vez de disparar um 2º stop.
  //
  // Em caso de falha (ex: api.live.stop rejeita por erro de rede), limpa
  // endSessionPromiseRef e `ending` antes de relançar — achado da verificação
  // da revisão cross-cutting: sem isso, a promise rejeitada ficava cacheada
  // pra sempre, travando o fechamento permanentemente (só o timeout de 15s
  // do main process acabava fechando a janela, sem nunca avisar o servidor
  // de verdade). Com o reset, uma nova tentativa (o main process reenviando
  // o cleanup) pode rodar o fluxo de novo.
  const endSession = useCallback(() => {
    if (!endSessionPromiseRef.current) {
      endSessionPromiseRef.current = (async () => {
        setEnding(true)
        try {
          // wasRecordingRef.current já reflete "gravou em algum momento
          // desta sessão" — setado no INÍCIO de toggleRecording (achado 🟠
          // da 4ª rodada: setar aqui, derivado de mediaRecorderRef.current,
          // ficava false se o operador tivesse parado a gravação manualmente
          // ANTES de encerrar a sessão — mediaRecorderRef já estaria null).
          // É pegajoso entre tentativas de endSession também (achado 🟠 da
          // 3ª rodada): stopRecordingIfActive zera mediaRecorderRef ANTES de
          // api.live.stop poder falhar, então recalcular a partir dele numa
          // 2ª tentativa (depois de uma 1ª falha de rede) sempre daria
          // false, mesmo tendo gravado.
          await stopRecordingIfActive()
          if (sessionRef.current?.sessionId) {
            await api.live.stop(sessionRef.current.sessionId, wasRecordingRef.current)
          }
        } catch (err) {
          endSessionPromiseRef.current = null
          setEnding(false)
          throw err
        }
      })()
    }
    return endSessionPromiseRef.current
  }, [stopRecordingIfActive])

  useEffect(() => {
    const unsubscribe = window.electronAPI?.onCleanupAndClose(async () => {
      // Heartbeat: avisa o main process (armCleanupSafetyTimer) que o
      // cleanup está de fato em andamento enquanto durar — sem isso, a
      // rede de segurança do main.js forçaria o fechamento da janela
      // ainda com a conversão/dialog de salvar em andamento, perdendo a
      // gravação em silêncio (achado 🔴 da revisão cross-cutting).
      window.electronAPI.reportCleanupProgress?.()
      const heartbeat = setInterval(() => window.electronAPI.reportCleanupProgress?.(), 4000)
      setCloseError(null)
      try {
        await endSession()
        window.electronAPI.cleanupDone()
      } catch (err) {
        // Falha ao encerrar via X da janela: não fecha sozinho, não chama
        // cleanupDone. reportCleanupFailed() avisa o main process (ver
        // main.js) pra resetar __cleanupStarted — sem isso, um 2º clique no
        // X só rearmava o timer de segurança, nunca reenviava o IPC de
        // cleanup, e a janela só fechava pelo timeout de 15s SEM nunca
        // avisar o servidor (sessão órfã). Com o reset, um novo X refaz o
        // fluxo (ending já foi resetado dentro de endSession).
        console.error('Falha ao encerrar sessão ao vivo:', err)
        setCloseError(err?.message || 'falha ao encerrar a sessão')
        window.electronAPI.reportCleanupFailed?.()
      } finally {
        clearInterval(heartbeat)
      }
    })
    return unsubscribe
  }, [endSession])

  function toggleRecording() {
    if (mediaRecorderRef.current) {
      stopRecordingIfActive().catch((err) => console.error('Falha ao parar gravação:', err))
      return
    }
    const canvas = canvasRef.current
    if (!canvas || typeof canvas.captureStream !== 'function') return
    const stream = canvas.captureStream(10)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9' })
    const chunks = []
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }
    recorder.start()
    // { recorder, chunks } — não recorder._chunks: mutar a instância nativa
    // de MediaRecorder com um campo de app é code smell (achado 🔵 da 5ª
    // rodada de verificação); um objeto próprio evita isso sem perder o
    // dono-por-instância que elimina a mistura de chunks entre gravações.
    mediaRecorderRef.current = { recorder, chunks }
    // Setado aqui, não dentro de endSession: é o único momento que sabe de
    // verdade que uma gravação começou, independente de quando/se a sessão
    // vier a ser encerrada depois.
    wasRecordingRef.current = true
    setRecordingError(null)
    startedAtRef.current = new Date().toISOString()
    setRecordingSecs(0)
    setRecording(true)
    recordingTimerRef.current = setInterval(() => setRecordingSecs((s) => s + 1), 1000)
  }

  // Trava/libera o mouse/teclado FÍSICO do usuário local da loja, via
  // BlockInput no companion (ver input_windows.go) — evita o usuário da
  // loja brigar pelo cursor com o operador remoto durante o suporte.
  // Fire-and-forget (mesmo padrão de sendMouseEvent/sendKeyEvent): sem ack
  // do companion nesta v1, o estado do botão é otimista.
  function toggleInputLock() {
    const next = !inputLocked
    sendInput({ type: next ? 'lock-local-input' : 'unlock-local-input' })
    setInputLocked(next)
  }

  // Liga/desliga o visor da webcam remota. Funciona nos dois modos (ver câmera
  // é observação). O estado real (on/em uso/sem câmera) vem por webcam-status.
  function toggleWebcam() {
    const next = !webcamRequested
    setWebcamRequested(next)
    sendWebcamControl(next)
    if (!next) setWebcamState('off')
  }

  // status !== 'reconnecting' (não status === 'connected': 'connecting' é
  // o handshake inicial, onde sendInput/sendMouseEvent já no-opam sozinhos
  // via ws.readyState !== OPEN — sem bug nenhum ali, então sem motivo pra
  // alargar o guard e arriscar comportamento diferente nesse caso):
  // achado 🟡 do code-reviewer — durante 'reconnecting' especificamente
  // (companion caiu, mas o relay dá uma folga antes de matar a sessão, ver
  // liveSessionRelay.js) o socket dashboard↔servidor CONTINUA aberto
  // (diferente de 'connecting'), então sem este guard todo
  // clique/mousemove seria mandado de verdade e descartado em silêncio em
  // routeMessage (companionWs null) — sem nenhum feedback.
  function handleMouseDown(e) {
    if (areaSelecting) {
      const rect = canvasRef.current.getBoundingClientRect()
      const x = e.clientX - rect.left
      const y = e.clientY - rect.top
      selectionDraggingRef.current = true
      setSelectionRect({ x0: x, y0: y, x1: x, y1: y })
      return
    }
    if (session?.mode !== 'normal' || status === 'reconnecting') return
    sendMouseEvent('mousedown', e.clientX, e.clientY, MOUSE_BUTTON[e.button] || 'left')
  }
  function handleMouseUp(e) {
    if (areaSelecting) {
      selectionDraggingRef.current = false
      finishAreaSelection()
      return
    }
    if (session?.mode !== 'normal' || status === 'reconnecting') return
    sendMouseEvent('mouseup', e.clientX, e.clientY, MOUSE_BUTTON[e.button] || 'left')
  }
  function handleMouseMove(e) {
    if (areaSelecting) {
      if (!selectionDraggingRef.current) return
      const rect = canvasRef.current.getBoundingClientRect()
      setSelectionRect((prev) => prev ? { ...prev, x1: e.clientX - rect.left, y1: e.clientY - rect.top } : prev)
      return
    }
    if (session?.mode !== 'normal' || status === 'reconnecting') return
    sendMouseEvent('mousemove', e.clientX, e.clientY)
  }

  // finishAreaSelection: converte o retângulo arrastado (em px CSS,
  // relativos à caixa exibida do canvas) pra px REAIS do canvas (podem
  // divergir — o canvas é exibido encolhido via maxWidth/maxHeight), recorta
  // num canvas temporário e manda pro clipboard local via IPC. Nunca toca no
  // companion/WS -- 100% local, ver preload.js writeClipboardImage.
  async function finishAreaSelection() {
    const canvas = canvasRef.current
    const rect = selectionRect
    setAreaSelecting(false)
    setSelectionRect(null)
    if (!canvas || !rect) return

    const box = canvas.getBoundingClientRect()
    const scaleX = canvas.width / box.width
    const scaleY = canvas.height / box.height
    const sx = Math.min(rect.x0, rect.x1) * scaleX
    const sy = Math.min(rect.y0, rect.y1) * scaleY
    const sw = Math.abs(rect.x1 - rect.x0) * scaleX
    const sh = Math.abs(rect.y1 - rect.y0) * scaleY

    // Seleção minúscula (clique sem arrastar de verdade) — provavelmente
    // engano, não uma área intencional.
    if (sw < 4 || sh < 4) return

    try {
      const crop = document.createElement('canvas')
      crop.width = Math.round(sw)
      crop.height = Math.round(sh)
      crop.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, crop.width, crop.height)
      const dataUrl = crop.toDataURL('image/png')
      const result = await window.electronAPI?.writeClipboardImage(dataUrl)
      if (!result?.ok) throw new Error(result?.error || 'Falha ao escrever no clipboard')
      setAreaCopyFeedback('copied')
    } catch (err) {
      console.error('Falha ao copiar área pro clipboard:', err)
      setAreaCopyFeedback('error')
    } finally {
      clearTimeout(areaCopyFeedbackTimeoutRef.current)
      areaCopyFeedbackTimeoutRef.current = setTimeout(() => setAreaCopyFeedback(null), 2500)
    }
  }

  function toggleAreaSelecting() {
    setAreaSelecting((prev) => !prev)
    setSelectionRect(null)
  }

  // Ref sempre com a versão mais recente de finishAreaSelection -- o
  // listener de window abaixo é registrado só quando areaSelecting muda,
  // então sem isso ficaria presa a um closure velho de selectionRect.
  const finishAreaSelectionRef = useRef(finishAreaSelection)
  finishAreaSelectionRef.current = finishAreaSelection

  // Achado 🟡 do code-reviewer (03/12/2026): o canvas fica encolhido dentro
  // de um container com overflow:auto -- se o operador soltar o botão do
  // mouse FORA do canvas durante o arrasto (bem provável), o onMouseUp do
  // canvas nunca dispara e a seleção fica travada num arrasto "fantasma"
  // sem recuperação (só cancelando no botão). Ouvir mouseup no window
  // também cobre esse caso; chamar finishAreaSelection() duas vezes
  // (canvas + window, quando o solta dentro do canvas) é seguro -- a 2ª
  // chamada vê selectionRect já null e não faz nada.
  useEffect(() => {
    if (!areaSelecting) return
    const onWindowMouseUp = () => {
      if (!selectionDraggingRef.current) return
      selectionDraggingRef.current = false
      finishAreaSelectionRef.current()
    }
    window.addEventListener('mouseup', onWindowMouseUp)
    return () => window.removeEventListener('mouseup', onWindowMouseUp)
  }, [areaSelecting])

  // handleWheel: rolagem do mouse/trackpad local vai pro remoto (ver
  // sendMouseWheel/agent injectMouseWheel) -- preventDefault pra não rolar
  // o container local (overflow:auto, linha acima) junto, que não tem nada
  // pra rolar de verdade e só confundiria. NÃO pode ser `onWheel` na JSX:
  // React 17+ registra onWheel/onTouchMove como passive por padrão, então
  // preventDefault() dentro dele é ignorado em silêncio (warning no
  // DevTools) -- achado do code-reviewer. Por isso vai via addEventListener
  // nativo com {passive:false} no useEffect abaixo, não como prop JSX.
  const handleWheel = useCallback((e) => {
    if (session?.mode !== 'normal' || status === 'reconnecting') return
    e.preventDefault()
    sendMouseWheel(e.deltaY)
  }, [session?.mode, status, sendMouseWheel])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', handleWheel)
  }, [handleWheel])

  // Teclas atualmente "pressionadas" do ponto de vista desta janela — toda
  // vez que o foco pode ter se perdido (blur, aba escondida, troca de
  // modo, desmontagem) soltamos tudo que ainda está aqui, por garantia.
  // Sem isso, qualquer evento que impeça o onKeyUp normal de disparar
  // (não só a tecla Windows — Alt-Tab, perder foco pro SO por qualquer
  // motivo) deixa a tecla logicamente travada na máquina remota pra
  // sempre, sem nenhum jeito de perceber até alguém tentar digitar de
  // novo e ver "outra coisa" acontecer na tela.
  const heldKeysRef = useRef(new Set())
  const visibleNormalCountRef = useNormalWindowVisibility()

  const releaseAllHeldKeys = useCallback(() => {
    heldKeysRef.current.forEach((code) => sendKeyEvent('keyup', code))
    heldKeysRef.current.clear()
  }, [sendKeyEvent])

  // Botão manual de emergência (ver EMERGENCY_RELEASE_KEYCODES) — rede de
  // segurança separada de releaseAllHeldKeys: cobre o caso em que o keyup
  // se perdeu ANTES desta janela sequer registrar a tecla como pressionada
  // (ex: ela foi aberta depois do keydown problemático).
  function releaseStuckKeys() {
    EMERGENCY_RELEASE_KEYCODES.forEach((code) => {
      sendKeyEvent('keyup', code)
      // Só remove do rastreamento as teclas que de fato soltamos aqui —
      // um clear() geral apagaria também teclas NÃO-modificadoras que o
      // operador ainda esteja legitimamente segurando (ex: uma letra em
      // repeat), fazendo o safety-net automático de blur/visibilitychange
      // "esquecer" delas e nunca soltá-las depois (achado 🟡 do
      // code-reviewer, 04/11/2026).
      heldKeysRef.current.delete(code)
    })
  }

  useEffect(() => {
    if (session?.mode !== 'normal') return
    function onKeyDown(e) {
      // FileBrowserModal aberto: nenhuma tecla é interceptada nem
      // encaminhada -- o operador está digitando num campo LOCAL (ex: o
      // caminho do painel remoto), não controlando a sessão ao vivo. Sai
      // ANTES de qualquer outro guard/interceptação (Win, Ctrl+V etc.)
      // pra nunca disputar o evento com o comportamento nativo do input.
      if (fileBrowserOpenRef.current) return
      if ((e.keyCode === VK_LWIN || e.keyCode === VK_RWIN) && visibleNormalCountRef.current !== 1) {
        return
      }
      // Ctrl+C NÃO é interceptado -- continua encaminhado normal pro
      // remoto logo abaixo (o Explorer da loja copia de verdade, igual
      // sempre fez). Isto só ACRESCENTA um efeito colateral: depois do
      // keydown real ser mandado, pergunta ao companion o que ficou no
      // clipboard remoto (handleCtrlCFromRemote) -- sem preventDefault,
      // sem return, sem bloquear nada (ao contrário de Ctrl+V abaixo).
      // e.repeat: só dispara 1x por tecla segurada, mesmo cuidado de
      // Ctrl+V (um Ctrl+C mantido não precisa perguntar várias vezes).
      if (e.ctrlKey && e.keyCode === VK_C && !e.repeat) {
        handleCtrlCFromRemote()
      }
      // Ctrl+V intercetado: nunca encaminha o keydown cru de 'V' — isso
      // colaria o clipboard da máquina REMOTA (área de transferência que o
      // Windows da loja já tinha). Em vez disso lê o clipboard LOCAL do
      // operador (Electron, via IPC) e manda clipboard-paste, que o
      // companion resolve numa chamada só (seta clipboard remoto + injeta
      // Ctrl+V).
      //
      // 🔴 bug real corrigido (code-reviewer): o `return` tinha que estar
      // FORA do `!e.repeat` — antes, um evento de auto-repeat (segurar
      // Ctrl+V, o SO manda keydown repetido) caía no `if` como falso e
      // SEGUIA pro fluxo normal abaixo, encaminhando o keydown cru de 'V'
      // pro remoto. Com Ctrl já down lá (reafirmado pelo próprio paste),
      // isso disparava um Ctrl+V de verdade na máquina remota — colando o
      // clipboard REMOTO, exatamente o vetor que esta interceptação existe
      // pra bloquear. Repeat agora só pula o disparo de UM novo paste, mas
      // continua interceptado/bloqueado (preventDefault + return) sempre.
      if (e.ctrlKey && e.keyCode === VK_V) {
        e.preventDefault()
        if (e.repeat) return
        // Checa arquivo ANTES de texto (dentro de pasteClipboardToRemote):
        // copiar um arquivo no Explorer não deixa nada útil no clipboard de
        // texto, então a ordem nunca rouba um paste de texto legítimo.
        pasteClipboardToRemote()
        return
      }
      // statusRef === 'reconnecting' (não "!== connected" — mesmo motivo
      // dos handlers de mouse acima: 'connecting' já no-opa sozinho via
      // ws.readyState, sem bug ali): mesmo achado 🟡 do code-reviewer —
      // durante 'reconnecting' o socket dashboard↔servidor segue aberto,
      // então sem isto o keydown seria mandado de verdade e descartado em
      // silêncio (companionWs null em routeMessage), sem nenhum feedback.
      // onKeyUp (abaixo) NÃO ganha o mesmo guard de propósito: soltar uma
      // tecla já rastreada em heldKeysRef precisa continuar acontecendo
      // pra não dessincronizar o rastreamento local, mesmo que o envio em
      // si vire no-op do outro lado.
      if (statusRef.current === 'reconnecting') return
      heldKeysRef.current.add(e.keyCode)
      sendKeyEvent('keydown', e.keyCode)
    }
    function onKeyUp(e) {
      // Mesmo guard do onKeyDown -- ver comentário lá.
      if (fileBrowserOpenRef.current) return
      if ((e.keyCode === VK_LWIN || e.keyCode === VK_RWIN) && !heldKeysRef.current.has(e.keyCode)) {
        return
      }
      // Keyup de 'V' sem keydown correspondente registrado (caso Ctrl+V
      // interceptado acima, que nunca adiciona a heldKeysRef) — não manda
      // um keyup órfão pro remoto, mesma fonte de verdade já usada pelo
      // resto deste rastreamento (ver releaseStuckKeys).
      if (e.keyCode === VK_V && !heldKeysRef.current.has(VK_V)) return
      heldKeysRef.current.delete(e.keyCode)
      sendKeyEvent('keyup', e.keyCode)
    }
    function onBlur() { releaseAllHeldKeys() }
    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') releaseAllHeldKeys()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      releaseAllHeldKeys()
    }
  }, [session?.mode, sendKeyEvent, releaseAllHeldKeys, pasteClipboardToRemote, handleCtrlCFromRemote])

  // winkeyhook (processo nativo separado, ver electron/main.js) manda 1
  // evento por combo detectado ANTES do Explorer local processá-lo --
  // aditivo ao onKeyDown acima (regra 3): quando o hook está ativo, o
  // Windows nunca entrega o keydown de Win/R/E/D pra esta janela (nem pra
  // nenhuma), então o caminho acima simplesmente não dispara pra essas
  // teclas -- sem duplo encaminhamento. Se o hook não estiver rodando por
  // qualquer motivo, nada chega aqui e o caminho acima (regra 3) continua
  // sendo a única rede, exatamente como antes desta sessão.
  useEffect(() => {
    if (session?.mode !== 'normal') return
    const unsubscribe = window.electronAPI?.onWinKeyCombo((combo) => {
      // Mesmo guard do onKeyDown/onKeyUp acima -- FileBrowserModal aberto
      // cobre a tela inteira, nenhum combo Win faz sentido ir pro remoto
      // nesse momento (e o hook roda em NÍVEL DE SO, nem passa pelo
      // onKeyDown local pra ser pego por ele).
      if (fileBrowserOpenRef.current) return
      if (combo === 'win-tap') {
        sendKeyEvent('keydown', VK_LWIN)
        sendKeyEvent('keyup', VK_LWIN)
        return
      }
      const keys = WIN_COMBO_KEYS[combo]
      if (!keys) return
      sendKeyEvent('keydown', VK_LWIN)
      keys.forEach((vk) => sendKeyEvent('keydown', vk))
      for (let i = keys.length - 1; i >= 0; i--) sendKeyEvent('keyup', keys[i])
      sendKeyEvent('keyup', VK_LWIN)
    })
    return unsubscribe
  }, [session?.mode, sendKeyEvent])

  if (!session) {
    return <div style={{ color: '#9ca3af', padding: 24, fontFamily: 'monospace' }}>Conectando à sessão...</div>
  }

  return (
    <div
      data-testid="live-session-dropzone"
      onDrop={handleDrop}
      onDragOver={acceptFileDrag}
      onDragEnter={acceptFileDrag}
      style={{ display: 'flex', flexDirection: 'column', height: '100vh', background: '#0f1117', color: '#e5e7eb', fontFamily: 'monospace' }}
    >
      {/* flexWrap: achado real (13/11/2026) -- esta janela NUNCA redimensiona
          sozinha pra caber a barra de ferramentas (o auto-resize via
          window:fit-topbar só existe na janela PRINCIPAL, App.jsx -- nunca
          foi ligado aqui). Com os controles de "baixar arquivo" somados aos
          de "enviar arquivo", a barra ficou mais larga que a janela e o
          campo de caminho saía da área visível sem rolagem nem aviso
          nenhum -- o operador clicava "Baixar arquivo" sem nunca ter visto
          o campo de texto, sempre recebendo "informe o caminho". Quebrar
          linha é a correção mínima que não depende de IPC novo nem de medir
          largura -- funciona em qualquer tamanho de janela. */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: '8px 16px', borderBottom: '1px solid #1e1e30' }}>
        <span>{session.mode === 'normal' ? '🖥 Normal' : '✍️ Shadow'} — {session.machineName || session.machineId}</span>
        <span style={{ color: status === 'connected' ? '#22c55e' : status === 'error' ? '#ef4444' : '#f59e0b' }}>
          {status === 'connected' ? 'Conectado'
            : status === 'error' ? 'Conexão perdida'
            : status === 'reconnecting' ? 'Reconectando à máquina remota...'
            : status === 'waiting-for-machine' ? 'Aguardando a máquina voltar...'
            : 'Conectando...'}
        </span>
        {recording && <span style={{ color: '#ef4444' }}>⏺ Gravando {recordingSecs}s</span>}
        {ending && <span style={{ color: '#f59e0b' }}>Encerrando sessão...</span>}
        <div style={{ flex: 1 }} />
        {closeError && <span style={{ color: '#ef4444' }}>Erro ao encerrar: {closeError} — feche a janela de novo pra tentar outra vez.</span>}
        {recordingError && <span style={{ color: '#ef4444' }}>Erro na gravação: {recordingError}</span>}
        {session.mode === 'normal' && (
          <button
            className={`btn ${inputLocked ? 'btn-danger' : 'btn-secondary'}`}
            onClick={toggleInputLock}
            disabled={ending || status !== 'connected'}
            title={status !== 'connected' ? 'Sem conexão com a sessão ao vivo' : undefined}
          >
            {inputLocked ? '🔓 Destravar usuário' : '🔒 Travar usuário'}
          </button>
        )}
        {session.mode === 'normal' && (
          <button
            className="btn btn-secondary"
            onClick={releaseStuckKeys}
            disabled={ending || status !== 'connected'}
            title="Solta Win/Ctrl/Alt/Shift caso alguma tenha ficado travada (ex: tecla abriu um menu e roubou o foco antes do keyup sair)"
          >
            ⌨️ Liberar teclas travadas
          </button>
        )}
        <button className={`btn ${recording ? 'btn-danger' : 'btn-secondary'}`} onClick={toggleRecording} disabled={ending}>
          {recording ? '⏹ Parar gravação' : '⏺ Gravar'}
        </button>
        <button
          className={`btn ${webcamRequested ? 'btn-danger' : 'btn-secondary'}`}
          onClick={toggleWebcam}
          disabled={ending || status !== 'connected'}
          title={status !== 'connected' ? 'Sem conexão com a sessão ao vivo' : 'Mostra a webcam da máquina remota, se houver'}
        >
          {webcamRequested ? '📷 Ocultar webcam' : '📷 Ver webcam'}
        </button>
        <button
          className={`btn ${areaSelecting ? 'btn-danger' : 'btn-secondary'}`}
          onClick={toggleAreaSelecting}
          disabled={ending}
          title="Arraste sobre a tela pra selecionar uma área e copiar pro clipboard do SEU computador (Ctrl+V fora do app)"
        >
          {areaSelecting ? '✕ Cancelar seleção' : '✂️ Copiar área'}
        </button>
        {areaCopyFeedback === 'copied' && <span style={{ color: '#22c55e' }}>Área copiada ✓</span>}
        {areaCopyFeedback === 'error' && <span style={{ color: '#ef4444' }}>Falha ao copiar área</span>}
        {session?.mode === 'normal' && (
          <div className="file-transfer-controls" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              className="btn btn-secondary"
              onClick={() => openFileBrowser(false)}
              disabled={ending || isTransferring || browsingRemote || status !== 'connected'}
              title={
                isTransferring ? 'Já existe uma transferência em andamento'
                  // browsingRemote: o modal está escondido de propósito
                  // enquanto o dialog nativo remoto espera o operador (ver
                  // handleBrowseRemote) -- reabrir manualmente agora cobriria
                  // o vídeo da sessão de novo, escondendo esse dialog.
                  : browsingRemote ? 'Aguardando o seletor de pasta na tela remota...'
                  : status !== 'connected' ? 'Sem conexão com a sessão ao vivo'
                  : undefined
              }
            >
              📁 Transferir arquivo...
            </button>
            {fileTransferProgress && typeof fileTransferProgress === 'object' && (
              <progress value={fileTransferProgress.bytesReceived} max={fileTransferProgress.bytesTotal || 1} />
            )}
            {fileTransferProgress === 'baixando pro seu computador...' && <span style={{ color: '#f59e0b' }}>Baixando pro seu computador...</span>}
            {fileTransferProgress === 'copiando arquivo da loja...' && <span style={{ color: '#f59e0b' }}>Copiando arquivo da loja...</span>}
            {fileTransferProgress === 'done-upload' && <span style={{ color: '#22c55e' }}>Arquivo enviado ✓</span>}
            {fileTransferProgress === 'done-download' && <span style={{ color: '#22c55e' }}>Arquivo baixado ✓</span>}
            {typeof fileTransferProgress === 'string' && fileTransferProgress.startsWith('pronto pra colar') && (
              <span style={{ color: '#22c55e' }}>{fileTransferProgress.replace('pronto pra colar', 'Pronto pra colar')}</span>
            )}
            {typeof fileTransferProgress === 'string' && fileTransferProgress.startsWith('error') && (
              <span style={{ color: '#ef4444' }}>{fileTransferProgress}</span>
            )}
          </div>
        )}
      </div>
      {fileBrowserOpen && (
        <FileBrowserModal
          localListing={localListing}
          remoteListing={remoteListing}
          requestLocalDir={requestLocalDir}
          requestRemoteDir={sendListRemoteDir}
          isTransferring={isTransferring}
          onClose={() => {
            // false: defensivo, pra uma reabertura manual futura (via
            // openFileBrowser) nunca herdar um "true" de um round-trip
            // anterior esquecido -- openFileBrowser(false) já cobre o
            // caminho normal, isto é só a rede de segurança.
            preserveListingOnReopenRef.current = false
            setFileBrowserOpen(false)
          }}
          onBrowseLocal={() => window.electronAPI?.pickLocalFolder()}
          onBrowseRemote={handleBrowseRemote}
          browsingRemote={browsingRemote}
          remoteConnected={status === 'connected'}
          preserveListing={preserveListingOnReopenRef.current}
          selectedLocal={selectedLocalFile}
          setSelectedLocal={setSelectedLocalFile}
          selectedRemote={selectedRemoteFile}
          setSelectedRemote={setSelectedRemoteFile}
          onSendToRemote={(localFullPath, fileName, destDir) => {
            sendLocalFileToRemote(localFullPath, fileName, destDir)
            setFileBrowserOpen(false)
          }}
          onSendToLocal={(remoteFullPath) => {
            sendRemoteFileToLocal(remoteFullPath, localListing?.path)
            setFileBrowserOpen(false)
          }}
        />
      )}
      {noImageReason && status === 'connected' && (
        <div role="status" style={{ padding: '8px 16px', color: '#f59e0b', borderBottom: '1px solid #1e1e30' }}>
          {NO_IMAGE_TEXT[noImageReason] || NO_IMAGE_DEFAULT} Tentando de novo automaticamente.
        </div>
      )}
      {machineSilent && status === 'error' && (
        <div role="status" style={{ padding: '8px 16px', color: '#ef4444', borderBottom: '1px solid #1e1e30' }}>
          A máquina está ligada, mas não respondeu ao pedido de acesso em {maxReopensWithoutAnswer} tentativas. Feche esta janela e abra de novo; se repetir, reinicie a máquina.
        </div>
      )}
      {webcamRequested && (webcamState === 'in-use' || webcamState === 'no-camera' || webcamState === 'error') && (
        <div role="status" style={{ padding: '8px 16px', color: '#f59e0b', borderBottom: '1px solid #1e1e30', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span>
            {webcamState === 'in-use'
              ? (webcamHolder
                  ? `A webcam dessa máquina está sendo usada por: ${webcamHolder}.`
                  : 'A webcam dessa máquina já está sendo usada por outro programa.')
              : webcamState === 'no-camera'
                ? 'Nenhuma webcam encontrada nessa máquina.'
                : 'Não foi possível abrir a webcam dessa máquina.'}
          </span>
          {webcamState === 'in-use' && webcamHolderPid && session?.mode === 'normal' && (
            <button
              type="button"
              onClick={() => {
                const alvo = webcamHolder || 'o programa'
                const maquina = session?.machineName || session?.machineId || 'esta máquina'
                if (window.confirm(`Encerrar ${alvo} em ${maquina} e tentar abrir a webcam de novo?\n\nIsso fecha esse programa na máquina do usuário.`)) {
                  sendWebcamKillHolder()
                }
              }}
              style={{ padding: '4px 10px', background: '#b91c1c', color: '#fff', border: 'none', borderRadius: 4, cursor: 'pointer', fontSize: 13, whiteSpace: 'nowrap' }}
            >
              Encerrar {webcamHolder || 'programa'} e tentar de novo
            </button>
          )}
        </div>
      )}
      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'auto' }}>
        <div style={{ position: 'relative', display: 'inline-block' }}>
          <canvas
            data-testid="live-canvas"
            ref={canvasRef}
            style={{ maxWidth: '100%', maxHeight: '100%', display: 'block', cursor: areaSelecting ? 'crosshair' : 'default' }}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onMouseMove={handleMouseMove}
          />
          {webcamRequested && webcamState === 'on' && (
            <div style={{ position: 'absolute', top: 8, right: 8, border: '2px solid #22c55e', borderRadius: 6, overflow: 'hidden', background: '#000', boxShadow: '0 2px 8px rgba(0,0,0,0.5)' }}>
              <canvas
                data-testid="webcam-canvas"
                ref={webcamCanvasRef}
                style={{ display: 'block', width: 240, height: 'auto' }}
              />
              <div style={{ position: 'absolute', bottom: 2, left: 4, fontSize: 10, color: '#22c55e', textShadow: '0 1px 2px #000' }}>webcam</div>
            </div>
          )}
          {areaSelecting && selectionRect && (
            <div
              data-testid="area-selection-rect"
              style={{
                position: 'absolute',
                left:   Math.min(selectionRect.x0, selectionRect.x1),
                top:    Math.min(selectionRect.y0, selectionRect.y1),
                width:  Math.abs(selectionRect.x1 - selectionRect.x0),
                height: Math.abs(selectionRect.y1 - selectionRect.y0),
                border: '1px dashed #3b82f6',
                background: 'rgba(59,130,246,0.15)',
                pointerEvents: 'none',
              }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
