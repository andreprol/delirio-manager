'use strict';

// services/clientIp.js — IP real do cliente atras do nginx (proxy_add_x_forwarded_for).
// So confia no X-Forwarded-For quando a conexao vem de loopback (o proprio nginx);
// usa o ULTIMO item (o que o nginx anexou), nunca o primeiro (forjavel pelo cliente).
// Nao mexe em `trust proxy` global.

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function clientIp(req) {
  const remote = req.socket?.remoteAddress || '';
  if (LOOPBACK.has(remote)) {
    const xff = req.headers?.['x-forwarded-for'];
    const raw = Array.isArray(xff) ? xff.join(',') : xff;
    if (raw) {
      const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return remote;
}

module.exports = { clientIp };
