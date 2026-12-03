'use strict';

// Gera URLs assinadas (SAS) de upload (escrita) e download (leitura) pro
// MESMO blob, pra transferência de arquivo operador→máquina remota
// (Acesso Remoto). Bytes do arquivo nunca passam por este servidor — o
// Dashboard sobe direto pro Blob com uploadUrl, e o companion baixa direto
// do Blob com downloadUrl. Ver docs/superpowers/specs/
// 2026-11-11-acesso-remoto-winkey-file-transfer-design.md.

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  BlobSASPermissions,
} = require('@azure/storage-blob');

const CONFIG_PATH    = path.join(__dirname, '..', 'config.json');
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2GB — ver spec, folga sobre instalador tipico
const SAS_TTL_MS     = 15 * 60 * 1000;         // 15min — mesmo valor aprovado no spec

// accountKey é segredo -- vem do Key Vault via BLOB_STORAGE_ACCOUNT_KEY (ver
// required-secrets.json + infra/load-secrets-from-keyvault.sh), nunca de
// config.json em texto puro (mesma classe do incidente ADMIN_SECRET de
// 01/12/2026). accountName/container NÃO são segredo -- default fixo aqui
// (achado ao vivo 03/12/2026: o config.json real de produção nunca teve
// bloco blobStorage nenhum, nem esses 2 campos; exigir edição manual de
// config.json na VM pra um valor que não é segredo e praticamente nunca
// muda só criava mais um jeito de a feature quebrar em silêncio -- config.json
// vira override opcional, não fonte obrigatória).
const DEFAULT_ACCOUNT_NAME = 'dtmanagerdr';
const DEFAULT_CONTAINER    = 'live-transfer';

function loadBlobStorageConfig() {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    cfg = {};
  }
  const accountKey  = process.env.BLOB_STORAGE_ACCOUNT_KEY;
  const accountName = (cfg.blobStorage && cfg.blobStorage.accountName) || DEFAULT_ACCOUNT_NAME;
  const container   = (cfg.blobStorage && cfg.blobStorage.container)   || DEFAULT_CONTAINER;
  if (!accountKey) {
    throw new Error('blobStorage não configurado -- faltando BLOB_STORAGE_ACCOUNT_KEY (env/Key Vault)');
  }
  return { accountName, accountKey, container };
}

// sanitizeFileName evita path traversal/caracteres invalidos de blob name —
// mantem so o nome final, sem diretorios.
function sanitizeFileName(fileName) {
  const base = path.basename(fileName).replace(/[^\w.\-áàâãéêíóôõúüçÁÀÂÃÉÊÍÓÔÕÚÜÇ ]/g, '_');
  // Azure Blob Storage rejeita/torna inacessivel blob terminado em ponto ou
  // espaco — so o caractere FINAL importa, pontos no meio (instalador.exe)
  // seguem normais.
  return base.replace(/[\s.]+$/, '');
}

// generateFileTransferUrls({fileName, fileSize}) -> {uploadUrl, downloadUrl, blobName}
// fileSize é OPCIONAL de propósito: usado na direção operador->remoto (o
// browser já sabe o tamanho do arquivo antes de pedir a SAS, ver
// routes/live.js /file/upload-url) pra rejeitar cedo, mas não existe ainda
// na direção remoto->operador (/file/download-url) -- o operador só informa
// um CAMINHO no remoto, o tamanho real só é descoberto quando o companion
// abre o arquivo pra ler. `undefined` pula a checagem explicitamente (não é
// um acidente de `undefined > número` ser falsy) -- a MESMA função de
// geração de SAS serve as 2 direções, só quem chama decide se valida antes.
function generateFileTransferUrls({ fileName, fileSize }) {
  if (fileSize !== undefined && fileSize > MAX_FILE_BYTES) {
    throw new Error(`Arquivo acima do limite de 2GB (recebido: ${fileSize} bytes)`);
  }

  const { accountName, accountKey, container } = loadBlobStorageConfig();
  const credential = new StorageSharedKeyCredential(accountName, accountKey);

  const safeFileName = sanitizeFileName(fileName);
  const blobName = `${crypto.randomUUID()}-${safeFileName}`;

  const now       = new Date();
  const startsOn  = new Date(now.getTime() - 5 * 60 * 1000); // folga de relogio
  const expiresOn = new Date(now.getTime() + SAS_TTL_MS);

  const baseParams = {
    containerName: container,
    blobName,
    startsOn,
    expiresOn,
    protocol: 'https',
  };

  const uploadSas = generateBlobSASQueryParameters(
    { ...baseParams, permissions: BlobSASPermissions.parse('cw') },
    credential,
  ).toString();

  const downloadSas = generateBlobSASQueryParameters(
    { ...baseParams, permissions: BlobSASPermissions.parse('r') },
    credential,
  ).toString();

  const blobUrlBase = `https://${accountName}.blob.core.windows.net/${container}/${encodeURIComponent(blobName)}`;

  return {
    uploadUrl:   `${blobUrlBase}?${uploadSas}`,
    downloadUrl: `${blobUrlBase}?${downloadSas}`,
    blobName,
  };
}

module.exports = { generateFileTransferUrls, MAX_FILE_BYTES };
