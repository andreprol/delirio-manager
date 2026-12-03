'use strict';

jest.mock('fs');
jest.mock('@azure/storage-blob', () => ({
  StorageSharedKeyCredential: jest.fn().mockImplementation((account, key) => ({ account, key })),
  generateBlobSASQueryParameters: jest.fn(() => ({ toString: () => 'sig=fake&se=fake' })),
  BlobSASPermissions: { parse: jest.fn((s) => s) },
}));

// Re-requer 'fs' AQUI DENTRO (não uma referência capturada 1x no topo do
// arquivo) porque jest.resetModules() no beforeEach troca de "geração" o
// registro de módulos — inclusive o automock de módulos core como 'fs' — a
// cada reset. Uma referência de 'fs' obtida antes do reset fica órfã; quem
// precisa configurar o mock que o blobSas.js (recém exigido após o reset)
// vai realmente usar tem que pedir 'fs' de novo, na mesma geração.
function mockConfig(cfg) {
  const fs = require('fs');
  fs.readFileSync.mockReturnValue(JSON.stringify(cfg));
}

// Registra beforeEach/afterEach que colocam BLOB_STORAGE_ACCOUNT_KEY no
// ambiente (valor presente por padrão -- testes que querem testar a ausência
// dele fazem `delete process.env.BLOB_STORAGE_ACCOUNT_KEY` dentro do próprio
// `it`). Fatorado pra não duplicar o mesmo bloco de 7 linhas nos 2 describes
// irmãos abaixo (cada cópia a mais empurrava a função pro limite do ESLint).
function useBlobAccountKeyEnv() {
  const ORIGINAL_ENV = process.env.BLOB_STORAGE_ACCOUNT_KEY;
  beforeEach(() => { process.env.BLOB_STORAGE_ACCOUNT_KEY = 'key'; });
  afterEach(() => { process.env.BLOB_STORAGE_ACCOUNT_KEY = ORIGINAL_ENV; });
}

// Dividido em 2 describes IRMÃOS no nível superior (em vez de 1 describe
// com todos os `it`s, ou 1 describe aninhando 2 outros — aninhar não ajuda,
// o ESLint conta o SPAN de linhas da função mais externa inteira) só pra
// ficar abaixo do limite de linhas por função do ESLint — nenhuma mudança
// de comportamento dos testes em si, `beforeEach` repetido em cada um.
// accountKey agora vem de process.env.BLOB_STORAGE_ACCOUNT_KEY (Key Vault em
// produção), não mais de config.json -- ver loadBlobStorageConfig em blobSas.js.
describe('blobSas.generateFileTransferUrls — validação de entrada', () => {
  useBlobAccountKeyEnv();

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  // config.json sem bloco blobStorage: accountName/container caem no default
  // fixo (não são segredo) -- só falta de verdade bloqueia (accountKey, via
  // env/Key Vault). Achado ao vivo 03/12/2026: exigir os 2 em config.json
  // void a feature inteira ficar quebrada em produção sem ninguém notar, já
  // que config.json real nunca tinha esse bloco.
  it('config.json sem bloco blobStorage usa os defaults, não lança (accountKey presente)', () => {
    mockConfig({});
    const { generateFileTransferUrls } = require('./blobSas');
    const result = generateFileTransferUrls({ fileName: 'a.txt', fileSize: 100 });
    expect(result.uploadUrl).toContain('dtmanagerdr.blob.core.windows.net');
    expect(result.uploadUrl).toContain('live-transfer');
  });

  it('lança erro claro se BLOB_STORAGE_ACCOUNT_KEY não está no ambiente', () => {
    delete process.env.BLOB_STORAGE_ACCOUNT_KEY;
    mockConfig({ blobStorage: { accountName: 'acc', container: 'live-transfer' } });
    const { generateFileTransferUrls } = require('./blobSas');
    expect(() => generateFileTransferUrls({ fileName: 'a.txt', fileSize: 100 }))
      .toThrow(/BLOB_STORAGE_ACCOUNT_KEY/);
  });

  it('recusa arquivo acima de 2GB', () => {
    mockConfig({ blobStorage: { accountName: 'acc', container: 'live-transfer' } });
    const { generateFileTransferUrls } = require('./blobSas');
    const TWO_GB_PLUS_1 = 2 * 1024 * 1024 * 1024 + 1;
    expect(() => generateFileTransferUrls({ fileName: 'a.txt', fileSize: TWO_GB_PLUS_1 }))
      .toThrow(/2GB/);
  });

  // fileSize ausente (direção remoto->operador, /file/download-url) nunca
  // deve lançar -- explícito aqui pra não depender de "undefined > número"
  // ser falsy por acidente continuar funcionando se alguém reescrever essa
  // checagem no futuro.
  it('fileSize ausente não lança (direção remoto->operador, tamanho desconhecido antecipadamente)', () => {
    mockConfig({ blobStorage: { accountName: 'acc', container: 'live-transfer' } });
    const { generateFileTransferUrls } = require('./blobSas');
    expect(() => generateFileTransferUrls({ fileName: 'relatorio.pdf' })).not.toThrow();
  });
});

describe('blobSas.generateFileTransferUrls — geração de URLs e nome do blob', () => {
  useBlobAccountKeyEnv();

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  it('retorna uploadUrl e downloadUrl pro mesmo blob, dentro do limite', () => {
    mockConfig({ blobStorage: { accountName: 'acc', container: 'live-transfer' } });
    const { generateFileTransferUrls } = require('./blobSas');
    const result = generateFileTransferUrls({ fileName: 'instalador.exe', fileSize: 1024 });
    expect(result.uploadUrl).toContain('acc.blob.core.windows.net');
    expect(result.uploadUrl).toContain('live-transfer');
    expect(result.downloadUrl).toContain('acc.blob.core.windows.net');
    expect(result.blobName).toMatch(/instalador\.exe$/);
    // uploadUrl e downloadUrl apontam pro MESMO blob
    const uploadPath = new URL(result.uploadUrl).pathname;
    const downloadPath = new URL(result.downloadUrl).pathname;
    expect(uploadPath).toBe(downloadPath);
  });

  it('remove ponto(s) finais do nome do arquivo — Azure rejeita blob terminado em ponto', () => {
    mockConfig({ blobStorage: { accountName: 'acc', container: 'live-transfer' } });
    const { generateFileTransferUrls } = require('./blobSas');
    const result = generateFileTransferUrls({ fileName: 'backup..', fileSize: 1024 });
    expect(result.blobName.endsWith('.')).toBe(false);
  });

  it('usa permissao cw (create+write) pro upload e r (read-only) pro download, mesmo blob/janela', () => {
    mockConfig({ blobStorage: { accountName: 'acc', container: 'live-transfer' } });
    const { generateFileTransferUrls } = require('./blobSas');
    const { generateBlobSASQueryParameters } = require('@azure/storage-blob');

    generateFileTransferUrls({ fileName: 'instalador.exe', fileSize: 1024 });

    expect(generateBlobSASQueryParameters).toHaveBeenCalledTimes(2);
    const [uploadCallArgs] = generateBlobSASQueryParameters.mock.calls[0];
    const [downloadCallArgs] = generateBlobSASQueryParameters.mock.calls[1];

    expect(uploadCallArgs.permissions).toBe('cw');
    expect(downloadCallArgs.permissions).toBe('r');

    // mesmo blob/container/janela de tempo pras duas chamadas -- só a permissao muda
    expect(uploadCallArgs.containerName).toBe(downloadCallArgs.containerName);
    expect(uploadCallArgs.blobName).toBe(downloadCallArgs.blobName);
    expect(uploadCallArgs.startsOn).toEqual(downloadCallArgs.startsOn);
    expect(uploadCallArgs.expiresOn).toEqual(downloadCallArgs.expiresOn);
  });
});
