'use strict'

// O servidor registra quem foi recusado por falta de admin secret (adminAuth.js).
// Os PCs de um escritório saem todos pelo mesmo IP: sem o nome do PC não dá para
// saber qual deles precisa da senha.
function withHostname(userAgent, hostname) {
  return `${userAgent} PC/${hostname.replace(/[^\w.-]/g, '_')}`
}

module.exports = { withHostname }
