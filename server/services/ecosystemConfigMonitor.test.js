'use strict';

describe('ecosystemConfigMonitor', () => {
  let monitor;
  let sendAlert;
  let getSecretMock;
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    jest.resetModules();
    getSecretMock = jest.fn();
    jest.doMock('@azure/keyvault-secrets', () => ({
      SecretClient: jest.fn().mockImplementation(() => ({ getSecret: getSecretMock })),
    }));
    jest.doMock('@azure/identity', () => ({ DefaultAzureCredential: jest.fn() }));
    jest.doMock('./resendAlert', () => ({ sendAlert: jest.fn().mockResolvedValue({ sent: true }) }));
    jest.doMock('./leaderElection', () => ({ isLeader: () => true }));
    monitor = require('./ecosystemConfigMonitor');
    sendAlert = require('./resendAlert').sendAlert;
  });

  afterEach(() => {
    monitor.stop();
    process.env = { ...ORIGINAL_ENV };
  });

  function valueFor(kvName) {
    const values = {
      'ADMIN-SECRET':      'admin-secret-value',
      'CLOCK-PROXY-TOKEN': 'clock-token-value',
      'CLOCK-PROXY-URL':   'http://192.168.14.1:4321',
      'DATABASE-URL':      'postgresql://fake',
      'BLOB-STORAGE-ACCOUNT-KEY': 'blob-key-value',
      'PFSENSE-ADMIN-PASS': 'pfsense-pass-value',
      'IPBAN-SAAS-API-KEY': 'ipban-key-value',
    };
    return values[kvName];
  }

  it('tudo presente no Key Vault E igual na memória do processo -- não alerta', async () => {
    process.env.ADMIN_SECRET      = 'admin-secret-value';
    process.env.CLOCK_PROXY_TOKEN = 'clock-token-value';
    process.env.CLOCK_PROXY_URL   = 'http://192.168.14.1:4321';
    process.env.DATABASE_URL      = 'postgresql://fake';
    process.env.BLOB_STORAGE_ACCOUNT_KEY = 'blob-key-value';
    process.env.PFSENSE_ADMIN_PASS = 'pfsense-pass-value';
    process.env.IPBAN_SAAS_API_KEY = 'ipban-key-value';
    getSecretMock.mockImplementation((name) => Promise.resolve({ value: valueFor(name) }));

    await monitor.checkOnce();

    expect(sendAlert).not.toHaveBeenCalled();
  });

  it('secret correto no Key Vault mas AUSENTE da memória do processo -- alerta "not-propagated" (achado pelo code-reviewer: 1ª versão classificava isso como "ok")', async () => {
    // process.env.ADMIN_SECRET nunca setado -- simula ecosystem.config.js
    // editado sem passar pelo bootstrap, ou pm2 resurrect com estado antigo.
    getSecretMock.mockImplementation((name) => Promise.resolve({ value: valueFor(name) }));

    await monitor.checkOnce();

    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      stage:       'Segredo correto no Key Vault, ausente no processo em execução',
      cooldownKey: expect.stringContaining('ecosystem-drift:not-propagated:'),
    }));
  });

  // As vars das outras secrets são setadas em process.env nos testes abaixo
  // pra isolar o cenário em teste (ADMIN_SECRET) -- sem isso, elas apareceriam
  // como "not-propagated" também (nenhum valor em memória), disparando um
  // 2º alerta inesperado.
  function setOtherSecretsInMemory() {
    process.env.CLOCK_PROXY_TOKEN = valueFor('CLOCK-PROXY-TOKEN');
    process.env.CLOCK_PROXY_URL   = valueFor('CLOCK-PROXY-URL');
    process.env.DATABASE_URL      = valueFor('DATABASE-URL');
    process.env.BLOB_STORAGE_ACCOUNT_KEY = valueFor('BLOB-STORAGE-ACCOUNT-KEY');
    process.env.PFSENSE_ADMIN_PASS = valueFor('PFSENSE-ADMIN-PASS');
    process.env.IPBAN_SAAS_API_KEY = valueFor('IPBAN-SAAS-API-KEY');
  }

  it('ADMIN_SECRET ausente/vazio no Key Vault -- alerta "missing"', async () => {
    setOtherSecretsInMemory();
    getSecretMock.mockImplementation((name) => {
      if (name === 'ADMIN-SECRET') return Promise.resolve({ value: '' });
      return Promise.resolve({ value: valueFor(name) });
    });

    await monitor.checkOnce();

    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      stage:       'Key Vault com segredo crítico ausente',
      cooldownKey: 'ecosystem-drift:missing:ADMIN_SECRET',
    }));
  });

  it('secret rotacionado no Key Vault, processo ainda com valor antigo em memória -- alerta "rotated"', async () => {
    setOtherSecretsInMemory();
    process.env.ADMIN_SECRET = 'valor-antigo-em-memoria';
    getSecretMock.mockImplementation((name) => Promise.resolve({ value: valueFor(name) }));

    await monitor.checkOnce();

    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      stage:       'Segredo rotacionado no Key Vault, processo não reiniciado',
      cooldownKey: 'ecosystem-drift:rotated:ADMIN_SECRET',
    }));
  });


  it('falha ao ler do Key Vault (rede/indisponível) -- não trata como ausente, não alerta', async () => {
    getSecretMock.mockRejectedValue(new Error('ETIMEDOUT'));

    await expect(monitor.checkOnce()).resolves.not.toThrow();

    expect(sendAlert).not.toHaveBeenCalled();
  });

  it('não é o líder -- não consulta o Key Vault nem alerta', async () => {
    jest.doMock('./leaderElection', () => ({ isLeader: () => false }));
    jest.resetModules();
    jest.doMock('@azure/keyvault-secrets', () => ({
      SecretClient: jest.fn().mockImplementation(() => ({ getSecret: getSecretMock })),
    }));
    jest.doMock('@azure/identity', () => ({ DefaultAzureCredential: jest.fn() }));
    jest.doMock('./resendAlert', () => ({ sendAlert: jest.fn().mockResolvedValue({ sent: true }) }));
    const freshMonitor = require('./ecosystemConfigMonitor');
    const sendAlertFresh = require('./resendAlert').sendAlert;

    await freshMonitor.checkOnce();

    expect(getSecretMock).not.toHaveBeenCalled();
    expect(sendAlertFresh).not.toHaveBeenCalled();
    freshMonitor.stop();
  });
});
