'use strict';

// Qual instalador do dashboard o link /downloads/dashboard entrega. A pasta
// acumula um .exe por versão, então "o primeiro .exe" era sempre um antigo
// (30/12/2026: uma VM entregava 1.0.100 e a outra 1.0.137, com a 1.0.149 no
// ar). latest.yml é a mesma fonte que o auto-update dos dashboards usa.

const fs   = require('fs');
const path = require('path');

function fileFromLatestYml(dir) {
  let yml;
  try {
    yml = fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8');
  } catch {
    return null;
  }
  const match = yml.match(/^path:[ \t]*(.+?)[ \t]*$/m);
  return match ? path.basename(match[1].replace(/^(['"])(.*)\1$/, '$2')) : null;
}

function versionOf(fileName) {
  const match = fileName.match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : [0, 0, 0];
}

function byVersionDesc(a, b) {
  const [va, vb] = [versionOf(a), versionOf(b)];
  return vb[0] - va[0] || vb[1] - va[1] || vb[2] - va[2];
}

// Nome do instalador atual em `dir`, ou null se não houver nenhum. Sem
// latest.yml utilizável, cai na maior versão da pasta.
function findDashboardInstaller(dir) {
  const installers = fs.readdirSync(dir).filter((f) => f.endsWith('.exe'));
  const current = fileFromLatestYml(dir);
  if (current && installers.includes(current)) return current;
  return installers.sort(byVersionDesc)[0] || null;
}

module.exports = { findDashboardInstaller };
