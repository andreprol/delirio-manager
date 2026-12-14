'use strict';

// Testa services/requiredSecretsCheck.js contra o required-secrets.json REAL
// do projeto (7 entradas hoje: ADMIN_SECRET, CLOCK_PROXY_TOKEN, CLOCK_PROXY_URL,
// DATABASE_URL, BLOB_STORAGE_ACCOUNT_KEY, PFSENSE_ADMIN_PASS, IPBAN_SAAS_API_KEY) — exatamente a
// lista que o boot do server.js usa, pra pegar se alguém tirar uma entrada
// sem querer.

function loadModule({ adminSecretPresent = true } = {}) {
  jest.resetModules();
  jest.doMock('../middleware/adminAuth', () => ({
    loadAdminSecret: jest.fn(() => (adminSecretPresent ? 'fake-admin-secret' : null)),
  }));
  return require('./requiredSecretsCheck');
}

const ALL_ENV_VARS = ['ADMIN_SECRET', 'CLOCK_PROXY_TOKEN', 'CLOCK_PROXY_URL', 'DATABASE_URL', 'BLOB_STORAGE_ACCOUNT_KEY', 'PFSENSE_ADMIN_PASS', 'IPBAN_SAAS_API_KEY'];

describe('requiredSecretsCheck', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    for (const v of ALL_ENV_VARS) delete process.env[v];
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  describe('getMissingRequiredSecrets', () => {
    it('todos os secrets presentes → lista vazia', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.BLOB_STORAGE_ACCOUNT_KEY = 'x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { getMissingRequiredSecrets } = loadModule({ adminSecretPresent: true });
      expect(getMissingRequiredSecrets()).toEqual([]);
    });

    it('todos ausentes → retorna as 7 entradas do required-secrets.json', () => {
      const { getMissingRequiredSecrets } = loadModule({ adminSecretPresent: false });
      const missing = getMissingRequiredSecrets().map(m => m.envVar);
      expect(missing).toEqual(expect.arrayContaining(ALL_ENV_VARS));
      expect(missing).toHaveLength(ALL_ENV_VARS.length);
    });

    it('BLOB_STORAGE_ACCOUNT_KEY ausente sozinho é detectado (regressão do incidente 03/12/2026)', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { getMissingRequiredSecrets } = loadModule({ adminSecretPresent: true });
      const missing = getMissingRequiredSecrets();
      expect(missing).toHaveLength(1);
      expect(missing[0].envVar).toBe('BLOB_STORAGE_ACCOUNT_KEY');
    });

    it('ADMIN_SECRET é resolvido via loadAdminSecret() (aceita fallback de config.json), não só process.env', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.BLOB_STORAGE_ACCOUNT_KEY = 'x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      // process.env.ADMIN_SECRET continua ausente — só o mock de loadAdminSecret() o resolve
      const { getMissingRequiredSecrets } = loadModule({ adminSecretPresent: true });
      expect(getMissingRequiredSecrets()).toEqual([]);
    });
  });

  describe('getMissingRequiredSecrets -- isolamento de secret único ausente', () => {
    it('PFSENSE_ADMIN_PASS ausente sozinho é detectado (módulo Bloqueio de IPs, 04/12/2026)', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.BLOB_STORAGE_ACCOUNT_KEY = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { getMissingRequiredSecrets } = loadModule({ adminSecretPresent: true });
      const missing = getMissingRequiredSecrets();
      expect(missing).toHaveLength(1);
      expect(missing[0].envVar).toBe('PFSENSE_ADMIN_PASS');
    });

    it('IPBAN_SAAS_API_KEY ausente sozinho é detectado (envio ao IPBan SaaS, 14/12/2026)', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.BLOB_STORAGE_ACCOUNT_KEY = 'x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      const { getMissingRequiredSecrets } = loadModule({ adminSecretPresent: true });
      const missing = getMissingRequiredSecrets();
      expect(missing).toHaveLength(1);
      expect(missing[0].envVar).toBe('IPBAN_SAAS_API_KEY');
    });
  });

  describe('checkRequiredSecretsAtBoot', () => {
    function makeLogger() {
      return { error: jest.fn(), info: jest.fn(), warn: jest.fn() };
    }

    it('nenhum secret ausente → não loga nem alerta', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.BLOB_STORAGE_ACCOUNT_KEY = 'x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { checkRequiredSecretsAtBoot } = loadModule({ adminSecretPresent: true });
      const logger = makeLogger();
      const sendAlert = jest.fn().mockResolvedValue({});
      checkRequiredSecretsAtBoot({ logger, sendAlert });
      expect(logger.error).not.toHaveBeenCalled();
      expect(sendAlert).not.toHaveBeenCalled();
    });

    it('CLOCK_PROXY_TOKEN ausente → usa a cooldownKey legada rh:token-missing (evita alerta duplicado com rhHealthMonitor)', () => {
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.BLOB_STORAGE_ACCOUNT_KEY = 'x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { checkRequiredSecretsAtBoot } = loadModule({ adminSecretPresent: true });
      const logger = makeLogger();
      const sendAlert = jest.fn().mockResolvedValue({});
      checkRequiredSecretsAtBoot({ logger, sendAlert });
      expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
        cooldownKey: 'rh:token-missing',
        source:      'Módulo RH',
      }));
    });

    it('ADMIN_SECRET ausente → usa a cooldownKey legada admin:secret-missing', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.BLOB_STORAGE_ACCOUNT_KEY = 'x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { checkRequiredSecretsAtBoot } = loadModule({ adminSecretPresent: false });
      const logger = makeLogger();
      const sendAlert = jest.fn().mockResolvedValue({});
      checkRequiredSecretsAtBoot({ logger, sendAlert });
      expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
        cooldownKey: 'admin:secret-missing',
        source:      'Delirio Manager',
      }));
    });

    it('BLOB_STORAGE_ACCOUNT_KEY ausente → cooldownKey genérica derivada do nome, loga o impacto', () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { checkRequiredSecretsAtBoot } = loadModule({ adminSecretPresent: true });
      const logger = makeLogger();
      const sendAlert = jest.fn().mockResolvedValue({});
      checkRequiredSecretsAtBoot({ logger, sendAlert });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('BLOB_STORAGE_ACCOUNT_KEY'));
      expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
        cooldownKey: 'secret:blob_storage_account_key-missing',
      }));
    });

    it('sendAlert rejeitando não lança — loga o erro do alerta e segue', async () => {
      process.env.CLOCK_PROXY_TOKEN = 'x';
      process.env.CLOCK_PROXY_URL = 'http://x';
      process.env.DATABASE_URL = 'postgres://x';
      process.env.PFSENSE_ADMIN_PASS = 'x';
      process.env.IPBAN_SAAS_API_KEY = 'x';
      const { checkRequiredSecretsAtBoot } = loadModule({ adminSecretPresent: true });
      const logger = makeLogger();
      const sendAlert = jest.fn().mockRejectedValue(new Error('Resend fora do ar'));
      expect(() => checkRequiredSecretsAtBoot({ logger, sendAlert })).not.toThrow();
      await Promise.resolve().then(() => {}).then(() => {}); // deixa a rejeição assentar
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Falha ao enviar alerta de BLOB_STORAGE_ACCOUNT_KEY'),
        expect.objectContaining({ error: 'Resend fora do ar' }),
      );
    });

    it('vários secrets ausentes → um alerta por secret, não agrupado', () => {
      const { checkRequiredSecretsAtBoot } = loadModule({ adminSecretPresent: false });
      const logger = makeLogger();
      const sendAlert = jest.fn().mockResolvedValue({});
      checkRequiredSecretsAtBoot({ logger, sendAlert });
      expect(sendAlert).toHaveBeenCalledTimes(ALL_ENV_VARS.length);
    });
  });
});
