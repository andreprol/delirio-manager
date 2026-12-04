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

// PHP snippet: garante a regra WAN type=block, source=alias, destination=lan.
const PHP_ENSURE_RULE = `
$ruleFound = false;
if (!is_array($config['filter']['rule'])) $config['filter']['rule'] = array();
foreach ($config['filter']['rule'] as $r) {
  if (isset($r['interface']) && $r['interface'] === 'wan' && isset($r['type']) && $r['type'] === 'block'
      && isset($r['source']['address']) && $r['source']['address'] === '${ALIAS_NAME}') {
    $ruleFound = true;
    break;
  }
}
if (!$ruleFound) {
  $config['filter']['rule'][] = array(
    'type' => 'block', 'interface' => 'wan', 'ipprotocol' => 'inet',
    'source' => array('address' => '${ALIAS_NAME}'),
    'destination' => array('network' => 'lan'),
    'descr' => 'Delirio Manager - bloqueio de IPs (forca bruta)',
    'tracker' => (string) time(),
  );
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
filter_configure();
echo '${RESULT_MARKER}OK';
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
if (count($removedIps) > 0) {
  write_config('Delirio Manager: desbloqueio de IP via dashboard (lote)');
  filter_configure();
}
echo '${RESULT_MARKER}' . json_encode($removedIps);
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
    try { return JSON.parse(raw); } catch { return []; }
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
