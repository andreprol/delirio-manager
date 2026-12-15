'use strict';

// server/services/pfsenseBlocklist.js — regras de negócio do bloqueio de IP
// por loja. Reaproveita o alias "block_range" (type host, lista de IPs
// separados por espaço) + regra WAN type=block já existente no pfSense do
// Escritório Central (achada ao vivo 04/12/2026) -- cria o mesmo par
// alias+regra nas lojas onde ainda não existe, em vez de inventar um nome
// novo.
//
// Nunca usa pfctl direto (ver feedback_pfctl_destructive.md) -- só
// write_config() + filter_configure(), o caminho "oficial" do pfSense que
// não corre risco de derrubar o NAT/outbound da loja.

const { openSession, execPhp } = require('./pfsensePortal');

const ALIAS_NAME = 'block_range';

// Octeto sem zero à esquerda (exceto "0" sozinho) -- aceitar "010.0.0.1" como
// "10.0.0.1" geraria a mesma string em formatos diferentes, duplicando
// entrada no alias/cache (achado pelo code-reviewer). Rejeita em vez de
// normalizar: é a forma mais simples de nunca ter duas strings pro mesmo IP.
const OCTET = '(0|[1-9]\\d{0,2})';
const IPV4_RE = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

function isValidIpv4(ip) {
  const m = IPV4_RE.exec(ip);
  if (!m) return false;
  return m.slice(1).every((o) => Number(o) <= 255);
}

// Faixas que nunca devem ir pro bloqueio: privadas/reservadas (bloquear
// derrubaria a própria LAN/VPN entre lojas), loopback, CGNAT, multicast/
// classe E e broadcast (achadas pelo code-reviewer -- não são risco de
// self-lockout de LAN, mas são entradas sem sentido no alias).
const PRIVATE_RANGES = [
  (a) => a === 10,
  (a, b) => a === 172 && b >= 16 && b <= 31,
  (a, b) => a === 192 && b === 168,
  (a) => a === 127,
  (a, b) => a === 169 && b === 254,
  (a) => a === 0,
  (a, b) => a === 100 && b >= 64 && b <= 127, // CGNAT (RFC 6598)
  (a) => a >= 224,                            // multicast (224-239) + classe E (240-255) + broadcast
];

function isPrivateOrReserved(ip) {
  const [a, b] = ip.split('.').map(Number);
  return PRIVATE_RANGES.some((check) => check(a, b));
}

function validateIpForBlocking(ip) {
  if (!isValidIpv4(ip)) return `IP inválido: ${ip}`;
  if (isPrivateOrReserved(ip)) return `IP ${ip} é privado/reservado -- bloquear quebraria a rede interna, recusado`;
  return null;
}

// PHP snippet: garante que o alias block_range existe e contém todos os $ips
// (lote) -- um write_config()+filter_configure() só pro lote inteiro, nunca
// um por IP (ver phpApplyIps abaixo pro porquê).
const PHP_UPSERT_ALIAS = `
if (!is_array($config['aliases']['alias'])) $config['aliases']['alias'] = array();
$found = false;
foreach ($config['aliases']['alias'] as &$a) {
  if ($a['name'] === '${ALIAS_NAME}') {
    $found = true;
    $addrs = ($a['address'] !== '') ? explode(' ', $a['address']) : array();
    foreach ($ips as $ip) { if (!in_array($ip, $addrs)) { $addrs[] = $ip; } }
    $a['address'] = implode(' ', $addrs);
    break;
  }
}
unset($a);
if (!$found) {
  $config['aliases']['alias'][] = array(
    'name' => '${ALIAS_NAME}', 'type' => 'host', 'address' => implode(' ', $ips),
    'descr' => 'Delirio Manager - IPs bloqueados (forca bruta)', 'detail' => '',
  );
}`;

// PHP snippet: garante a regra block_range como regra FLOATING + quick,
// sempre a primeira do grupo floating (que pfSense avalia antes de qualquer
// grupo por interface, wan incluído).
//
// Achado real 04/12/2026: a versão anterior fazia $config['filter']['rule'][]
// (append no fim) -- regras WAN de NAT port-forward (ex: RDP 3389/3390,
// type=pass, geradas com 'quick' implícito pelo próprio pfSense) ficavam
// ANTES da nossa no array, então pf casava o pass da porta encaminhada
// primeiro e nunca chegava a avaliar nosso block pra esse tráfego -- exatamente
// o vetor que motivou a feature (brute force contra RDP reportado pelo Zamak).
// 2 rodadas de code-review pegaram 2 versões erradas do fix:
// 1ª (buscar índice da 1ª regra com interface==='wan'): ALTO -- regra
//    floating guarda interface como lista ("wan,lan") ou via campo
//    'floating', nunca 'wan' sozinho, então uma floating rule quick cobrindo
//    WAN (gerência/VPN/ICMP) nunca batia no critério e podia continuar antes.
// 2ª (array_unshift pro índice 0 do array, mas regra continuando
//    interface='wan' sem floating): CRÍTICO -- pfSense renderiza TODO o
//    grupo floating antes de QUALQUER grupo por interface, independente de
//    posição no array ($config['filter']['rule'] só decide ordem relativa
//    DENTRO de cada grupo). Como a regra não era floating, ela caía no grupo
//    "wan" e continuava depois de qualquer floating rule pré-existente.
// 3ª tentativa (array_unshift + floating+quick, implementada abaixo): válida
// e necessária pro caso geral (garante nosso bloqueio antes de qualquer
// floating rule OU regra wan/lan comum pré-existente) -- mas TESTADA AO VIVO
// no EC (04/12/2026, pfctl -s rules real) e confirmada INSUFICIENTE pro caso
// que motivou a feature: regra pass NAT-associada (RDP 3389/3390) continuou
// avaliando ANTES do nosso bloqueio mesmo com floating+quick+topo do array.
// Causa raiz lida direto em /etc/inc/filter.inc (pfSense real, fonte): regras
// "pass" NAT-associadas (port-forward com "filter rule association") são
// geradas por filter_nat_rules_generate() -- função SEPARADA que lê direto de
// $config['nat'], não do array $config['filter']['rule'] -- e essa função
// roda ANTES de filter_rules_generate() (a que processa nosso array,
// floating incluso) na montagem do pf.conf final. É uma limitação
// ARQUITETURAL do pfSense: nenhuma regra em $config['filter']['rule'],
// floating+quick ou não, consegue ser avaliada antes de uma regra pass
// NAT-associada. Mexer só nesse array nunca resolve o caso RDP.
// ⚠️ RESSALVA 15/12/2026: esse teste de 04/12 foi feito com o pf JA recusando
// o ruleset (regra floating sem direction, ver PHP_ENSURE_RULE) -- a regra de
// bloqueio nunca chegou a carregar, entao a conclusao acima pode estar errada.
// Retestar o caso RDP depois que as lojas voltarem a carregar regras.
// Mantido mesmo assim porque é estritamente melhor que o append-no-fim
// original pra QUALQUER tráfego que não bata numa porta com NAT port-forward
// configurado -- só não cobre o vetor específico do incidente. Resolver o
// caso NAT exige outra abordagem (editar a regra NAT em si com origem
// negada, mover o serviço pra trás de VPN, ou pacote dedicado tipo
// pfBlockerNG que atua numa camada anterior ao NAT) -- decisão de produto,
// não implementada aqui sem validação do André.
//
// Preserva o 'tracker' da regra antiga se já existia (acha antes de
// remover) -- recriar com tracker novo em toda chamada (bloqueio é operação
// frequente) quebraria o gráfico de tráfego por regra e o "Diff config" do
// pfSense passaria a mostrar remoção+criação a cada add/remove de IP, mesmo
// sendo logicamente a mesma regra.
//
// Limitação conhecida (documentada, não resolvida aqui): não existe allowlist
// pra um pass específico por IP que precise valer mesmo se aquele IP cair no
// alias block_range -- como a regra é sempre a 1ª avaliada (entre regras
// não-NAT), qualquer pass nessas condições deixa de valer silenciosamente.
// Mitigação hoje é só o guard de self-lockout do IP WAN do próprio pfSense
// (getWanIpOrThrow); não há guard equivalente pra outros IPs de acesso
// legítimo (ex: terceiros com VPN fixa).
const PHP_ENSURE_RULE = `
if (!is_array($config['filter']['rule'])) $config['filter']['rule'] = array();
$oldTracker = null;
foreach ($config['filter']['rule'] as $r) {
  if (isset($r['type']) && $r['type'] === 'block'
      && isset($r['source']['address']) && $r['source']['address'] === '${ALIAS_NAME}') {
    $oldTracker = $r['tracker'] ?? null;
    break;
  }
}
$config['filter']['rule'] = array_values(array_filter($config['filter']['rule'], function ($r) {
  return !(isset($r['type']) && $r['type'] === 'block'
      && isset($r['source']['address']) && $r['source']['address'] === '${ALIAS_NAME}');
}));
// 'direction' + 'disablereplyto' (incidente 15/12/2026): floating sem direction
// vira "any" e, numa interface WAN com gateway, o pfSense gera
// "block quick on {wan} reply-to (...)" -- o pf recusa ("direction must be
// explicit with rules that specify routing") e NAO carrega o ruleset inteiro;
// fica preso no ultimo que carregou. Aconteceu nas 10 lojas de 04/12 a 15/12:
// nenhuma mudanca de regra/NAT (nem este bloqueio) entrou em vigor nesse periodo.
// 'in' = trafego que chega pela WAN (o que a regra quer barrar); reply-to nao
// serve pra nada em regra block.
$myRule = array(
  'type' => 'block', 'interface' => 'wan', 'floating' => 'yes', 'quick' => 'yes',
  'direction' => 'in', 'disablereplyto' => 'yes', 'ipprotocol' => 'inet',
  'source' => array('address' => '${ALIAS_NAME}'),
  'destination' => array('network' => 'lan'),
  'descr' => 'Delirio Manager - bloqueio de IPs (forca bruta) - NAO EDITAR VIA GUI, gerenciado pelo Delirio Manager',
  'tracker' => $oldTracker !== null ? $oldTracker : (string) time(),
);
array_unshift($config['filter']['rule'], $myRule);`;

// Conserta NO LUGAR uma regra block_range antiga (sem direction/reply-to
// desligado) sem recriar nem mudar de posicao -- usado no desbloqueio, que
// tambem roda filter_configure e, com a regra quebrada no config.xml, nunca
// conseguiria recarregar o pf (achado do code-reviewer, 15/12/2026).
const PHP_FIX_EXISTING_RULE = `
$dmRuleFixed = false;
$dmHasRule = false;
if (is_array($config['filter']['rule'])) {
  foreach ($config['filter']['rule'] as &$dmR) {
    if (isset($dmR['type']) && $dmR['type'] === 'block'
        && isset($dmR['source']['address']) && $dmR['source']['address'] === '${ALIAS_NAME}') {
      $dmHasRule = true;
      if (($dmR['direction'] ?? '') !== 'in' || !isset($dmR['disablereplyto'])) {
        $dmR['direction'] = 'in';
        $dmR['disablereplyto'] = 'yes';
        $dmRuleFixed = true;
      }
    }
  }
  unset($dmR);
}`;

// filter_configure() so agenda o reload em background: se o pfctl recusar,
// o EXECPHP devolvia 'OK' do mesmo jeito -- foi isso que escondeu o incidente
// de 04/12 a 15/12/2026. Por isso o reload e SINCRONO e sempre conferido.
const PHP_RELOAD = `
filter_configure_sync();`;

// Confere (sem carregar nada) duas coisas e deixa $dmReloadFail = null (ok)
// ou a mensagem de erro:
// 1) 'pfctl -nf rules.debug': o arquivo gerado e aceito -- da a mensagem real
//    do pf quando nao e.
// 2) se a regra existe no config, ela esta CARREGADA no kernel: linha com
//    <block_range> e SEM reply-to. O -n nao pega falha de carga (ex.: limite
//    de table-entries) nem reload que saiu cedo; e o ruleset antigo (pre
//    15/12/2026) tinha a regra com reply-to, entao so <block_range> nao basta.
// Precisa de $dmHasRule definido antes.
const PHP_VERIFY_LOADED = `
global $g;
$dmRulesFile = (isset($g['tmp_path']) ? $g['tmp_path'] : '/tmp') . '/rules.debug';
$dmOut = array(); $dmRc = 0;
exec('/sbin/pfctl -nf ' . escapeshellarg($dmRulesFile) . ' 2>&1', $dmOut, $dmRc);
$dmReloadFail = ($dmRc === 0) ? null : ('pfSense recusou as regras: ' . implode(' | ', array_slice($dmOut, 0, 3)));
if ($dmReloadFail === null && $dmHasRule) {
  $dmSr = array();
  exec('/sbin/pfctl -sr 2>/dev/null', $dmSr);
  $dmLoaded = false;
  foreach ($dmSr as $dmL) {
    if (strpos($dmL, '<${ALIAS_NAME}>') !== false && strpos($dmL, 'reply-to') === false) { $dmLoaded = true; break; }
  }
  if (!$dmLoaded) $dmReloadFail = 'regra de bloqueio nao esta carregada no pf (pfctl -sr)';
}`;

// Aplica um LOTE de IPs numa chamada EXECPHP só -- um único write_config()+
// filter_configure() pro lote inteiro, em vez de um por IP. Incidente real
// 04/12/2026: bloquear 19 IPs em 10 lojas ao mesmo tempo (10 sessões
// paralelas x ~20 round-trips cada, 1 write+reload por IP) estourou o timeout
// de HTTP em metade das lojas sob a carga concorrente -- DNS/TLS isolados
// respondiam em <300ms, então o gargalo real era repetir write_config()+
// filter_configure() (caro, reescreve config.xml inteiro + recarrega pf)
// 19 vezes por loja em vez de 1.
function phpApplyIps(ips) {
  const ipsLit = JSON.stringify(ips); // ips já validados como IPv4 estrito -- JSON de array de string é literal de array PHP válido
  return `
global $config;
$ips = ${ipsLit};
${PHP_UPSERT_ALIAS}
${PHP_ENSURE_RULE}
write_config('Delirio Manager: bloqueio de IP via dashboard (lote)');
${PHP_RELOAD}
$dmHasRule = true;
${PHP_VERIFY_LOADED}
echo '${RESULT_MARKER}' . ($dmReloadFail === null ? 'OK' : 'FAIL:' . $dmReloadFail);
`;
}

// Remove um LOTE de IPs numa chamada só, mesma lógica de 1 write+reload pro
// lote inteiro. Devolve (via echo) o JSON dos IPs que de fato estavam no
// alias e foram removidos, pra quem chama reportar certo por IP.
function phpRemoveIps(ips) {
  const ipsLit = JSON.stringify(ips);
  return `
global $config;
$ips = ${ipsLit};
$removedIps = array();
if (is_array($config['aliases']['alias'])) {
  foreach ($config['aliases']['alias'] as &$a) {
    if ($a['name'] === '${ALIAS_NAME}') {
      $addrs = ($a['address'] !== '') ? explode(' ', $a['address']) : array();
      foreach ($ips as $ip) { if (in_array($ip, $addrs)) { $removedIps[] = $ip; } }
      $addrs = array_values(array_diff($addrs, $ips));
      $a['address'] = implode(' ', $addrs);
      break;
    }
  }
  unset($a);
}
${PHP_FIX_EXISTING_RULE}
if (count($removedIps) > 0 || $dmRuleFixed) {
  write_config('Delirio Manager: desbloqueio de IP via dashboard (lote)');
  ${PHP_RELOAD}
}
// Sempre confere, mesmo sem mudanca: numa 2a tentativa depois de um FAIL o
// alias ja esta gravado ($removedIps vazio) e pular a conferencia devolveria
// sucesso falso -- e o dashboard apagaria o registro com o pf ainda preso no
// ruleset antigo (achado do code-reviewer, 2a rodada).
// Se o timeout HTTP (30s) estourar, o PHP segue rodando no pfSense: o config
// pode ficar aplicado com o painel mostrando falha. Repetir e seguro.
${PHP_VERIFY_LOADED}
echo '${RESULT_MARKER}' . ($dmReloadFail === null ? json_encode($removedIps) : 'FAIL:' . $dmReloadFail);
`;
}

const PHP_LIST_IPS = `
global $config;
$out = array();
if (is_array($config['aliases']['alias'])) {
  foreach ($config['aliases']['alias'] as $a) {
    if ($a['name'] === '${ALIAS_NAME}') {
      $out = ($a['address'] !== '') ? explode(' ', $a['address']) : array();
      break;
    }
  }
}
echo json_encode($out);
`;

const PHP_WAN_IP = `echo get_interface_ip('wan');`;

// Marcador pra isolar o payload real de qualquer ruído que o PHP imprima
// antes dele (warning/notice do próprio pfSense sob carga, comum com
// display_errors ligado) -- achado pelo code-reviewer: comparar a resposta
// inteira com 'OK' (igualdade estrita) faz um warning qualquer marcar o LOTE
// INTEIRO como falha mesmo que write_config()+filter_configure() já tenham
// rodado com sucesso. Sempre pega o que vem DEPOIS da última ocorrência do
// marcador, nunca a resposta crua.
const RESULT_MARKER = '###DM_RESULT###';
function afterMarker(raw) {
  const idx = raw.lastIndexOf(RESULT_MARKER);
  return (idx === -1 ? raw : raw.slice(idx + RESULT_MARKER.length)).trim();
}

// Serializa toda operação de escrita (read-modify-write de $config) por
// domínio -- duas chamadas concorrentes na MESMA loja (plausível, o secret
// X-Admin-Secret é compartilhado) liam o mesmo $config em memória cada uma
// e a última a escrever descartava a mudança da outra sem erro visível
// (CRÍTICO/ALTO achados pelo code-reviewer). O `.catch(() => {})` no elo da
// fila garante que uma falha numa chamada não trava as próximas.
const domainLocks = new Map();
function withDomainLock(domain, fn) {
  const prev = domainLocks.get(domain) || Promise.resolve();
  const run = prev.then(fn, fn);
  domainLocks.set(domain, run.catch(() => {}));
  return run;
}

async function withSession(domain, fn) {
  return withDomainLock(domain, async () => {
    const session = await openSession(domain);
    return fn(session);
  });
}

// Lê o IP WAN do pfSense. Falha-fechado: se a leitura vier vazia (sessão
// caiu, CSRF rejeitado, função pfSense retornou erro), ABORTA em vez de
// seguir como se fosse seguro -- o guard anti-lockout só vale alguma coisa
// se tratar "não sei" como "não bloqueia" (CRÍTICO achado pelo code-reviewer:
// a versão anterior tratava falha de leitura como "seguro, pode prosseguir").
async function getWanIpOrThrow(session, domain) {
  const wanIp = (await execPhp(session, PHP_WAN_IP)).trim();
  if (!wanIp) {
    throw new Error(`Não foi possível confirmar o IP WAN do pfSense ${domain} antes de bloquear -- abortado por segurança`);
  }
  return wanIp;
}

// Lista os IPs atualmente no alias block_range de uma loja (fonte de
// verdade é o pfSense, não o cache do banco).
async function listIps(domain) {
  return withSession(domain, async (session) => {
    const raw = await execPhp(session, PHP_LIST_IPS);
    // Resposta ilegivel NAO vira lista vazia: o /sync apagaria o cache da loja
    // e (com o IPBan SaaS) limparia a lista negra de todas as maquinas dela.
    let ips;
    try { ips = JSON.parse(raw); } catch {
      throw new Error(`Resposta ilegivel do pfSense ${domain} ao listar IPs -- loja nao sincronizada`);
    }
    if (!Array.isArray(ips)) {
      throw new Error(`Resposta inesperada do pfSense ${domain} ao listar IPs -- loja nao sincronizada`);
    }
    return ips;
  });
}

// Aplica uma lista de IPs numa loja abrindo UMA ÚNICA sessão (login) E uma
// ÚNICA chamada EXECPHP pro lote inteiro (ver phpApplyIps) -- nem 1 login
// por IP (MÉDIO achado pelo code-reviewer, 1ª rodada), nem 1 write_config()+
// filter_configure() por IP (fix do incidente 04/12/2026, 2ª rodada: isso é
// que estourava o timeout de 15s sob 10 lojas em paralelo). Devolve um
// resultado por IP, na mesma ordem de entrada; uma falha de sessão (loja
// offline) propaga pro chamador isolar por loja, não por IP.
async function addIpsToStore(domain, ips) {
  return withSession(domain, async (session) => {
    const wanIp = await getWanIpOrThrow(session, domain);
    const resultByIp = new Map();
    const toApply = [];
    for (const ip of ips) {
      const invalid = validateIpForBlocking(ip);
      if (invalid) { resultByIp.set(ip, { ip, ok: false, error: invalid, statusCode: 400 }); continue; }
      if (ip === wanIp) {
        resultByIp.set(ip, {
          ip, ok: false, statusCode: 409,
          error: `Recusado: ${ip} é o próprio IP WAN do pfSense (${domain}) -- bloquearia o acesso administrativo`,
        });
        continue;
      }
      toApply.push(ip);
    }
    if (toApply.length) {
      const result = afterMarker(await execPhp(session, phpApplyIps(toApply)));
      for (const ip of toApply) {
        resultByIp.set(ip, result === 'OK'
          ? { ip, ok: true }
          : { ip, ok: false, error: `Falha ao aplicar bloqueio em ${domain}: ${result || '(sem resposta)'}` });
      }
    }
    return ips.map((ip) => resultByIp.get(ip));
  });
}

async function removeIpsFromStore(domain, ips) {
  return withSession(domain, async (session) => {
    const resultByIp = new Map();
    const toRemove = [];
    for (const ip of ips) {
      if (!isValidIpv4(ip)) { resultByIp.set(ip, { ip, ok: false, error: `IP inválido: ${ip}`, statusCode: 400 }); continue; }
      toRemove.push(ip);
    }
    if (toRemove.length) {
      const raw = afterMarker(await execPhp(session, phpRemoveIps(toRemove)));
      if (raw.startsWith('FAIL:')) {
        // config.xml ja foi gravado, mas o pf nao carregou -- nao confirmar o
        // desbloqueio (quem chama mantem o registro no banco e mostra o erro).
        for (const ip of toRemove) {
          resultByIp.set(ip, { ip, ok: false, error: `Falha ao aplicar desbloqueio em ${domain}: ${raw.slice(5)}` });
        }
        return ips.map((ip) => resultByIp.get(ip));
      }
      let removed;
      try { removed = new Set(JSON.parse(raw)); } catch { removed = new Set(); }
      for (const ip of toRemove) resultByIp.set(ip, { ip, ok: true, removed: removed.has(ip) });
    }
    return ips.map((ip) => resultByIp.get(ip));
  });
}

// Wrappers de 1 IP só -- mantidos pra uso pontual (ex: sync não precisa).
// Pré-validam ANTES de abrir sessão (statusCode 400 sem custar um login).
async function addIp(domain, ip) {
  const invalid = validateIpForBlocking(ip);
  if (invalid) { const e = new Error(invalid); e.statusCode = 400; throw e; }
  const [result] = await addIpsToStore(domain, [ip]);
  if (!result.ok) { const e = new Error(result.error); e.statusCode = result.statusCode || 500; throw e; }
  return { ok: true };
}

async function removeIp(domain, ip) {
  if (!isValidIpv4(ip)) { const e = new Error(`IP inválido: ${ip}`); e.statusCode = 400; throw e; }
  const [result] = await removeIpsFromStore(domain, [ip]);
  if (!result.ok) { const e = new Error(result.error); e.statusCode = result.statusCode || 500; throw e; }
  return { ok: true, removed: result.removed };
}

module.exports = {
  ALIAS_NAME,
  isValidIpv4,
  isPrivateOrReserved,
  validateIpForBlocking,
  addIpsToStore,
  removeIpsFromStore,
  listIps,
  addIp,
  removeIp,
};
