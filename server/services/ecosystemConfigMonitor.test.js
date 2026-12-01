'use strict';

describe('ecosystemConfigMonitor', () => {
  let monitor;
  let sendAlert;
  let readFileSyncMock;

  beforeEach(() => {
    jest.resetModules();
    readFileSyncMock = jest.fn();
    jest.doMock('fs', () => ({ readFileSync: (...args) => readFileSyncMock(...args) }));
    jest.doMock('./resendAlert', () => ({ sendAlert: jest.fn().mockResolvedValue({ sent: true }) }));
    jest.doMock('./leaderElection', () => ({ isLeader: () => true }));
    monitor = require('./ecosystemConfigMonitor');
    sendAlert = require('./resendAlert').sendAlert;
  });

  afterEach(() => {
    monitor.stop();
  });

  const FULL_CONFIG = `
    env: {
      ADMIN_SECRET:      'abc123',
      CLOCK_PROXY_TOKEN: 'def456',
      CLOCK_PROXY_URL:   'http://192.168.14.1:4321',
    },
  `;

  it('todas as vars presentes -- não dispara alerta', () => {
    readFileSyncMock.mockReturnValue(FULL_CONFIG);

    monitor.checkOnce();

    expect(sendAlert).not.toHaveBeenCalled();
  });

  it('ADMIN_SECRET ausente -- alerta imediato com cooldownKey próprio', () => {
    const withoutAdminSecret = FULL_CONFIG.replace(/ADMIN_SECRET:\s*'abc123',\n/, '');
    readFileSyncMock.mockReturnValue(withoutAdminSecret);

    monitor.checkOnce();

    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      stage:       'ecosystem.config.js com variável crítica ausente',
      cooldownKey: 'ecosystem-drift:ADMIN_SECRET',
      detail:      expect.stringContaining('ADMIN_SECRET'),
    }));
  });

  it('várias vars ausentes -- um alerta só, cooldownKey combinado e ordenado', () => {
    readFileSyncMock.mockReturnValue('env: { PORT: 3847 },');

    monitor.checkOnce();

    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      cooldownKey: 'ecosystem-drift:ADMIN_SECRET,CLOCK_PROXY_TOKEN,CLOCK_PROXY_URL',
    }));
  });

  it('ADMIN_SECRET com valor vazio -- tratado como ausente (buraco achado pelo code-reviewer)', () => {
    const emptyValue = FULL_CONFIG.replace("ADMIN_SECRET:      'abc123',", "ADMIN_SECRET:      '',");
    readFileSyncMock.mockReturnValue(emptyValue);

    monitor.checkOnce();

    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      cooldownKey: 'ecosystem-drift:ADMIN_SECRET',
    }));
  });

  it('ADMIN_SECRET comentado -- tratado como ausente (buraco achado pelo code-reviewer)', () => {
    const commented = FULL_CONFIG.replace("ADMIN_SECRET:      'abc123',", "// ADMIN_SECRET:      'abc123',");
    readFileSyncMock.mockReturnValue(commented);

    monitor.checkOnce();

    expect(sendAlert).toHaveBeenCalledWith(expect.objectContaining({
      cooldownKey: 'ecosystem-drift:ADMIN_SECRET',
    }));
  });

  it('arquivo ilegível (ENOENT) -- não crasha e não alerta', () => {
    readFileSyncMock.mockImplementation(() => { throw new Error('ENOENT: no such file or directory'); });

    expect(() => monitor.checkOnce()).not.toThrow();
    expect(sendAlert).not.toHaveBeenCalled();
  });

  it('não é o líder -- não lê o arquivo nem alerta', () => {
    jest.doMock('./leaderElection', () => ({ isLeader: () => false }));
    jest.resetModules();
    jest.doMock('fs', () => ({ readFileSync: (...args) => readFileSyncMock(...args) }));
    jest.doMock('./resendAlert', () => ({ sendAlert: jest.fn().mockResolvedValue({ sent: true }) }));
    const freshMonitor = require('./ecosystemConfigMonitor');
    const sendAlertFresh = require('./resendAlert').sendAlert;

    freshMonitor.checkOnce();

    expect(readFileSyncMock).not.toHaveBeenCalled();
    expect(sendAlertFresh).not.toHaveBeenCalled();
    freshMonitor.stop();
  });
});
