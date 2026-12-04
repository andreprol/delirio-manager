'use strict';

// server/services/pfsensePortal.js — client genérico de automação do pfSense
// via diag_command.php (EXECPHP), mesmo mecanismo já usado pra NAT (ver
// project_delirio_infra) e validado ao vivo nesta sessão (04/12/2026) pra
// ler aliases/regras do pfSense do Escritório Central.
//
// pfSense 2.x não tem API REST habilitada por padrão nesta frota -- login
// por formulário HTML + CSRF (csrf_magic) é o único caminho disponível sem
// instalar um pacote novo em 10 firewalls de produção.
//
// Certificado self-signed em todos os pfSenses -- rejectUnauthorized:false
// é necessário e intencional aqui (rede interna, não é tráfego público).

const https = require('https');
const { URL } = require('url');

const PFSENSE_USER = process.env.PFSENSE_ADMIN_USER || 'admin';
const PFSENSE_PASS = process.env.PFSENSE_ADMIN_PASS || '';

function httpRequest(urlStr, { method = 'GET', body = null, cookies = [], headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const payload = body ? new URLSearchParams(body).toString() : null;
    const reqHeaders = {
      ...headers,
      ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
      ...(payload ? {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(payload),
      } : {}),
    };

    const req = https.request({
      hostname: url.hostname,
      port:     url.port || 443,
      path:     url.pathname + url.search,
      method,
      headers:  reqHeaders,
      rejectUnauthorized: false, // self-signed, rede interna -- ver nota acima
      // 30s (não 15s) -- write_config()+filter_configure() no pfSense pode
      // demorar alguns segundos sob carga; incidente real 04/12/2026: bloqueio
      // em lote (até então 1 write+reload por IP) estourou 15s em metade das
      // lojas sob concorrência (10 sessões simultâneas), mesmo com DNS/TLS
      // respondendo em <300ms isoladamente (confirmado ao vivo, loja por loja).
      timeout: 30000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });

    req.on('timeout', () => req.destroy(new Error(`Timeout ao conectar em ${url.hostname}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractCsrf(html) {
  const m1 = html.match(/var csrfMagicToken = "(sid:[^"]+)"/);
  if (m1) return m1[1];
  const m2 = html.match(/name="__csrf_magic" value="([^"]+)"/);
  return m2 ? m2[1] : null;
}

function extractSetCookies(headers) {
  const raw = headers['set-cookie'] || [];
  return raw.map((c) => c.split(';')[0]);
}

function unescapeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// Abre sessão autenticada no pfSense de uma loja. Lança erro se login/CSRF
// falharem -- quem chama decide se isso vira "loja offline/erro" (não deve
// derrubar a operação nas outras lojas, ver pfsenseBlocklist.js).
async function openSession(domain) {
  if (!PFSENSE_PASS) {
    throw new Error('PFSENSE_ADMIN_PASS não configurado (env/Key Vault)');
  }

  const base = `https://${domain}`;
  const r1 = await httpRequest(`${base}/`);
  const csrf1 = extractCsrf(r1.body);
  let cookies = extractSetCookies(r1.headers);
  if (!csrf1) throw new Error(`CSRF não encontrado na página de login (${domain})`);

  const r2 = await httpRequest(`${base}/`, {
    method: 'POST',
    cookies,
    body: { __csrf_magic: csrf1, usernamefld: PFSENSE_USER, passwordfld: PFSENSE_PASS, login: 'Login' },
  });
  cookies = extractSetCookies(r2.headers).length ? extractSetCookies(r2.headers) : cookies;

  const r3 = await httpRequest(`${base}/diag_command.php`, { cookies });
  const csrf2 = extractCsrf(r3.body);
  if (!csrf2 || /Usuário ou senha inválidos|invalid.*credentials/i.test(r3.body)) {
    throw new Error(`Login falhou no pfSense ${domain} (CSRF ausente após auth)`);
  }

  return { base, cookies, csrf: csrf2 };
}

// Executa PHP via diag_command.php (EXECPHP) numa sessão já aberta e devolve
// o conteúdo de <pre>, com entidades HTML decodificadas.
//
// O pfSense gera um csrf_magic NOVO a cada resposta de página -- numa sessão
// com mais de uma chamada (ex: ler o WAN IP e depois aplicar a regra), usar
// sempre o token da abertura da sessão falha na 2ª chamada em versões que
// rotacionam o token por POST. Por isso: sempre reextrai e atualiza
// session.csrf a partir da resposta, e detecta token inválido explicitamente
// em vez de devolver silenciosamente uma string vazia (achado pelo
// code-reviewer -- esse caminho de 2 chamadas nunca tinha sido exercitado
// contra um pfSense real, só mockado nos testes).
async function execPhp(session, phpCode) {
  const r = await httpRequest(`${session.base}/diag_command.php`, {
    method: 'POST',
    cookies: session.cookies,
    body: { __csrf_magic: session.csrf, txtPHPCommand: phpCode, submit: 'EXECPHP' },
  });

  const freshCsrf = extractCsrf(r.body);
  if (freshCsrf) session.csrf = freshCsrf;

  if (/invalid.*csrf.*token/i.test(r.body)) {
    throw new Error(`CSRF inválido/expirado em ${session.base} -- sessão precisa ser reaberta`);
  }

  const m = r.body.match(/<pre[^>]*>([\s\S]*?)<\/pre>/);
  return m ? unescapeXml(m[1]) : '';
}

module.exports = { openSession, execPhp };
