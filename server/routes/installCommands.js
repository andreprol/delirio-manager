'use strict';

// Comandos de instalação (agent e dashboard) mostrados no dashboard. O texto
// fica só no banco, nunca no código: o repositório é público.
//
// adminAuth em 100% das rotas (router.use, mesmo padrão de watchlist.js): quem
// altera um comando decide o que outra pessoa vai colar num PowerShell.

const express = require('express');
const router  = express.Router();
const db      = require('../db-pg');
const { adminAuth }    = require('../middleware/adminAuth');
const { asyncHandler } = require('../middleware/asyncHandler');

const COMMAND_KEYS       = ['agent', 'dashboard'];
const MAX_COMMAND_LENGTH = 4000;

router.use(adminAuth);

function validateCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return 'Comando vazio';
  if (command.trim().length > MAX_COMMAND_LENGTH) return `Comando passa de ${MAX_COMMAND_LENGTH} caracteres`;
  return null;
}

// GET /api/install-commands — sempre as duas chaves; command null = não cadastrado
router.get('/', asyncHandler(async (req, res) => {
  const saved = new Map((await db.getInstallCommands()).map((row) => [row.key, row]));
  res.json(COMMAND_KEYS.map((key) => ({
    key,
    command:   saved.get(key)?.command    ?? null,
    updatedAt: saved.get(key)?.updated_at ?? null,
  })));
}));

// PUT /api/install-commands/:key  { command: "..." }
router.put('/:key', asyncHandler(async (req, res) => {
  const { key } = req.params;
  if (!COMMAND_KEYS.includes(key)) return res.status(404).json({ error: 'Comando desconhecido' });

  const invalid = validateCommand(req.body.command);
  if (invalid) return res.status(400).json({ error: invalid });

  const row = await db.saveInstallCommand(key, req.body.command.trim());
  res.json({ key: row.key, command: row.command, updatedAt: row.updated_at });
}));

module.exports = router;
