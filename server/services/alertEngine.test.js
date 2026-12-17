'use strict';

/**
 * Testes unitários do AlertEngine.
 * Cada bloco de testes re-importa o módulo via resetModules para garantir
 * Maps internos (cpuAlertStart, offlineAlertCooldown) em estado limpo.
 */

describe('alertEngine', () => {
  let alertEngine;
  let dbMock;
  let broadcastMock;
  let sendMailMock;

  // Configura e re-importa o módulo do zero em cada teste
  function setupModule({ emailEnabled = false, offlineEnabled, isLeader = true, autoWake = false } = {}) {
    jest.resetModules();

    sendMailMock  = jest.fn().mockResolvedValue({});
    broadcastMock = jest.fn();

    const cfg = emailEnabled
      ? {
          alerts: {
            email: {
              enabled:   true,
              to:        ['ti@delirio.com.br'],
              smtp_host: 'smtp.test',
              smtp_port: 587,
              user:      'u',
              pass:      'p',
            },
            teams: { enabled: false },
          },
        }
      : { alerts: { email: { enabled: false }, teams: { enabled: false } } };

    if (offlineEnabled !== undefined) cfg.alerts.offlineEnabled = offlineEnabled;
    if (autoWake) cfg.autoWake = { enabled: true };

    dbMock = {
      getMachinesStale:          jest.fn(() => []),
      getAllMachines:             jest.fn(() => []),
      setMachineStatus:          jest.fn(),
      addEvent:                  jest.fn(),
      getMetrics:                jest.fn(() => []),
      getAlerts:                 jest.fn(() => []),
      getMachinesDRDue:          jest.fn(() => []),
      getMachinesWolTesting:     jest.fn(() => []),
      getMachinesAutoWolTesting: jest.fn(() => []),
      getMachinesOfflineForWake: jest.fn(() => []),
      createCommand:             jest.fn(),
      setWolStatus:              jest.fn(),
    };

    jest.doMock('../db-pg', () => dbMock);
    jest.doMock('./websocket', () => ({ broadcast: broadcastMock }));
    jest.doMock('./wolBiosGuide', () => ({
      getBiosGuide: jest.fn(() => ({
        manufacturer: 'ASUS',
        model:        'ROG STRIX',
        path:         'Advanced > APM Configuration > Power On By LAN',
        note:         null,
      })),
    }));
    jest.doMock('nodemailer', () => ({
      createTransport: jest.fn(() => ({ sendMail: sendMailMock })),
    }));
    jest.doMock('fs', () => ({
      ...jest.requireActual('fs'),
      readFileSync: jest.fn().mockImplementation((p, ...args) => {
        if (String(p).includes('config.json')) return JSON.stringify(cfg);
        return jest.requireActual('fs').readFileSync(p, ...args);
      }),
    }));
    // default: lider, preserva o comportamento de todos os testes já
    // existentes abaixo — só o describe "checkAll — leader guard" pede
    // isLeader: false.
    jest.doMock('./leaderElection', () => ({ isLeader: () => isLeader }));

    alertEngine = require('./alertEngine');
  }

  beforeEach(() => setupModule());

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  // ── checkAll smoke ────────────────────────────────────────────────────────
  describe('checkAll', () => {
    it('executa sem erro quando db retorna listas vazias', async () => {
      await expect(alertEngine.checkAll()).resolves.not.toThrow();
    });

    it('não chama db.setMachineStatus quando não há máquinas stale', async () => {
      await alertEngine.checkAll();
      expect(dbMock.setMachineStatus).not.toHaveBeenCalled();
    });
  });

  // ── checkAutoWake: relay na mesma /24 ─────────────────────────────────────
  describe('checkAutoWake relay', () => {
    const TARGET = {
      id: 'kione', hostname: 'KIONE', display_name: 'Kione', location: 'Escritorio',
      ip_interno: '192.168.17.214', mac: 'AA:BB:CC:DD:EE:FF', last_seen: '2026-07-10T20:00:00Z',
    };
    const peer = (over) => ({
      id: 'p', hostname: 'P', status: 'online', location: 'Escritorio',
      ip_interno: '192.168.17.20', last_metrics: null, ...over,
    });

    beforeEach(() => setupModule({ autoWake: true }));

    it('PC de casa (outra /24) no mesmo grupo NAO e usado como relay', async () => {
      dbMock.getMachinesOfflineForWake.mockReturnValue([TARGET]);
      dbMock.getAllMachines.mockReturnValue([peer({ id: 'casa', ip_interno: '192.168.0.10' })]);
      await alertEngine.checkAll();
      expect(dbMock.createCommand).not.toHaveBeenCalled();
    });

    it('par da mesma /24 e usado como relay', async () => {
      dbMock.getMachinesOfflineForWake.mockReturnValue([TARGET]);
      dbMock.getAllMachines.mockReturnValue([
        peer({ id: 'casa', ip_interno: '192.168.0.10' }),
        peer({ id: 'esc-02' }),
      ]);
      await alertEngine.checkAll();
      expect(dbMock.createCommand).toHaveBeenCalledWith('esc-02', 'wol', { mac: TARGET.mac, targetId: 'kione' });
    });
  });

  describe('checkAutoWake broadcast', () => {
    it('envia broadcast quando o relay casa por placa que nao e a primeira', async () => {
      await setupModule({ autoWake: true });
      const target = { id: 'kione', hostname: 'KIONE', location: 'Escritorio', ip_interno: '192.168.17.214',
        mac: 'AA:BB:CC:DD:EE:FF', last_seen: '2026-07-10T20:00:00Z' };
      const relay = { id: 'esc-02', hostname: 'P', status: 'online', location: 'Escritorio', ip_interno: '',
        last_metrics: { ips: ['100.67.84.67', '192.168.17.20'] } };
      dbMock.getMachinesOfflineForWake.mockReturnValue([target]);
      dbMock.getAllMachines.mockReturnValue([relay]);
      await alertEngine.checkAll();
      expect(dbMock.createCommand).toHaveBeenCalledWith('esc-02', 'wol',
        { mac: target.mac, targetId: 'kione', broadcast: '192.168.17.255' });
    });
  });

  // ── checkOffline ─────────────────────────────────────────────────────────
  describe('checkOffline', () => {
    const MACHINE = {
      id:           'mach-01',
      hostname:     'PC-BOH',
      display_name: 'BOH Principal',
      location:     'Cidade',
      last_seen:    '2026-07-10T20:00:00Z',
      online_since: null,
    };

    it('marca máquina stale como offline no banco', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();
      expect(dbMock.setMachineStatus).toHaveBeenCalledWith('mach-01', 'offline');
    });

    it('emite broadcast machine:offline com campos corretos', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();
      const [, payload] = broadcastMock.mock.calls.find(([e]) => e === 'machine:offline');
      expect(payload).toMatchObject({
        machineId:   'mach-01',
        displayName: 'BOH Principal',
        location:    'Cidade',
      });
    });

    it('usa hostname como displayName quando display_name é null', async () => {
      dbMock.getMachinesStale.mockReturnValue([{ ...MACHINE, display_name: null }]);
      await alertEngine.checkAll();
      const [, payload] = broadcastMock.mock.calls.find(([e]) => e === 'machine:offline');
      expect(payload.displayName).toBe('PC-BOH');
    });

    it('usa "Sem localidade" quando location é null', async () => {
      dbMock.getMachinesStale.mockReturnValue([{ ...MACHINE, location: null }]);
      await alertEngine.checkAll();
      const [, payload] = broadcastMock.mock.calls.find(([e]) => e === 'machine:offline');
      expect(payload.location).toBe('Sem localidade');
    });

    it('registra addEvent offline para a máquina', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();
      expect(dbMock.addEvent).toHaveBeenCalledWith('mach-01', 'offline', expect.any(String));
    });

    it('emite broadcast alert via fireAlert', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();
      const call = broadcastMock.mock.calls.find(([e, p]) => e === 'alert' && p?.type === 'offline');
      expect(call).toBeDefined();
      expect(call[1].machineId).toBe('mach-01');
    });

    it('processa múltiplas máquinas stale independentemente', async () => {
      const m2 = { ...MACHINE, id: 'mach-02', hostname: 'PC-ECF' };
      dbMock.getMachinesStale.mockReturnValue([MACHINE, m2]);
      await alertEngine.checkAll();
      expect(dbMock.setMachineStatus).toHaveBeenCalledTimes(2);
      expect(dbMock.setMachineStatus).toHaveBeenCalledWith('mach-01', 'offline');
      expect(dbMock.setMachineStatus).toHaveBeenCalledWith('mach-02', 'offline');
    });
  });

  // ── cooldown de email offline ─────────────────────────────────────────────
  describe('checkOffline — cooldown de email (30 min)', () => {
    const MACHINE = {
      id:           'mach-cd',
      hostname:     'PC-CD',
      display_name: 'PC Cooldown',
      location:     'Loja',
      last_seen:    '2026-07-10T20:00:00Z',
      online_since: null,
    };

    beforeEach(() => setupModule({ emailEnabled: true }));

    it('envia email na primeira detecção offline', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();
      expect(sendMailMock).toHaveBeenCalledTimes(1);
    });

    it('suprime email na segunda detecção dentro do cooldown de 30min', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();
      await alertEngine.checkAll();
      expect(sendMailMock).toHaveBeenCalledTimes(1);
    });

    it('clearOfflineCooldown permite email imediato na próxima queda', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();                           // 1º alerta — envia email
      alertEngine.clearOfflineCooldown('mach-cd');      // reseta cooldown
      await alertEngine.checkAll();                           // 2º alerta — deve enviar email novamente
      expect(sendMailMock).toHaveBeenCalledTimes(2);
    });

    it('broadcast machine:offline sempre dispara, mesmo no cooldown', async () => {
      dbMock.getMachinesStale.mockReturnValue([MACHINE]);
      await alertEngine.checkAll();
      await alertEngine.checkAll();
      const offlineCalls = broadcastMock.mock.calls.filter(([e]) => e === 'machine:offline');
      expect(offlineCalls).toHaveLength(2); // broadcast sempre, email só 1x
    });
  });

  // ── checkMetricThresholds ─────────────────────────────────────────────────
  describe('checkMetricThresholds', () => {
    function machine(extra = {}) {
      return {
        id:           'mach-t',
        hostname:     'PC-T',
        display_name: 'PC Threshold',
        status:       'online',
        last_metrics: JSON.stringify({ cpuPct: 0, cpuTempC: 0, diskFreeGB: 100 }),
        ...extra,
      };
    }

    function rule(type, threshold, duration_mins = 0) {
      return [{ enabled: 1, type, threshold, duration_mins }];
    }

    it('ignora máquina com status offline', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ status: 'offline' })]);
      dbMock.getAlerts.mockReturnValue(rule('cpu_high', 80));
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'cpu_high' }));
    });

    it('ignora máquina sem last_metrics', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: null })]);
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.anything());
    });

    it('não lança exceção com last_metrics corrompido', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: 'not{json' })]);
      await expect(alertEngine.checkAll()).resolves.not.toThrow();
    });

    it('regra desabilitada (enabled = 0) não gera alerta', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 99 }) })]);
      dbMock.getAlerts.mockReturnValue([{ enabled: 0, type: 'cpu_high', threshold: 80, duration_mins: 0 }]);
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'cpu_high' }));
    });

    // CPU high ─────────────────────────────────────────────────────────────
    it('CPU abaixo do threshold — sem alerta cpu_high', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 50 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('cpu_high', 80, 5));
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'cpu_high' }));
    });

    it('CPU acima do threshold mas tempo insuficiente — sem alerta ainda', async () => {
      jest.useFakeTimers();
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 90 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('cpu_high', 80, 5));
      await alertEngine.checkAll(); // inicia timer — elapsed = 0 min
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'cpu_high' }));
    });

    it('CPU acima do threshold por tempo suficiente — alerta cpu_high dispara', async () => {
      jest.useFakeTimers();
      const m = machine({ last_metrics: JSON.stringify({ cpuPct: 90 }) });
      dbMock.getAllMachines.mockReturnValue([m]);
      dbMock.getAlerts.mockReturnValue(rule('cpu_high', 80, 5));

      await alertEngine.checkAll();              // inicia timer em t=0
      jest.advanceTimersByTime(6 * 60000); // avança 6 min → elapsed 6 >= 5
      await alertEngine.checkAll();              // dispara alerta

      const call = broadcastMock.mock.calls.find(([e, p]) => e === 'alert' && p?.type === 'cpu_high');
      expect(call).toBeDefined();
      expect(call[1].machineId).toBe('mach-t');
    });

    it('alerta cpu_high reseta timer após disparar (não faz spam)', async () => {
      jest.useFakeTimers();
      const m = machine({ last_metrics: JSON.stringify({ cpuPct: 90 }) });
      dbMock.getAllMachines.mockReturnValue([m]);
      dbMock.getAlerts.mockReturnValue(rule('cpu_high', 80, 5));

      await alertEngine.checkAll();
      jest.advanceTimersByTime(6 * 60000);
      await alertEngine.checkAll(); // dispara e reseta timer
      await alertEngine.checkAll(); // elapsed = 0 → não dispara
      jest.advanceTimersByTime(6 * 60000);
      await alertEngine.checkAll(); // dispara novamente após nova espera

      const calls = broadcastMock.mock.calls.filter(([e, p]) => e === 'alert' && p?.type === 'cpu_high');
      expect(calls).toHaveLength(2); // apenas 2 disparos, não 3
    });

    it('CPU cai abaixo do threshold — timer limpo, sem alerta mesmo após espera', async () => {
      jest.useFakeTimers();
      const mHigh = machine({ last_metrics: JSON.stringify({ cpuPct: 90 }) });
      const mLow  = machine({ last_metrics: JSON.stringify({ cpuPct: 30 }) });
      dbMock.getAllMachines.mockReturnValue([mHigh]);
      dbMock.getAlerts.mockReturnValue(rule('cpu_high', 80, 5));

      await alertEngine.checkAll();           // inicia timer
      dbMock.getAllMachines.mockReturnValue([mLow]);
      jest.advanceTimersByTime(6 * 60000);
      await alertEngine.checkAll();           // CPU baixa → timer limpo, sem alerta

      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'cpu_high' }));
    });

    // Temperatura high ─────────────────────────────────────────────────────
    it('temperatura acima do threshold — alerta temp_high', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 0, cpuTempC: 75 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('temp_high', 70));
      await alertEngine.checkAll();
      expect(broadcastMock).toHaveBeenCalledWith('alert', expect.objectContaining({
        machineId: 'mach-t',
        type:      'temp_high',
      }));
    });

    it('temperatura abaixo do threshold — sem alerta temp_high', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 0, cpuTempC: 60 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('temp_high', 70));
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'temp_high' }));
    });

    it('temperatura = 0 não dispara temp_high (sensor ausente)', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 0, cpuTempC: 0 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('temp_high', 0));
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'temp_high' }));
    });

    // Disco low ────────────────────────────────────────────────────────────
    it('disco livre abaixo do threshold — alerta disk_low', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 0, cpuTempC: 0, diskFreeGB: 3 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('disk_low', 5));
      await alertEngine.checkAll();
      expect(broadcastMock).toHaveBeenCalledWith('alert', expect.objectContaining({
        machineId: 'mach-t',
        type:      'disk_low',
      }));
    });

    it('disco livre acima do threshold — sem alerta disk_low', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ cpuPct: 0, cpuTempC: 0, diskFreeGB: 20 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('disk_low', 5));
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'disk_low' }));
    });

    it('diskFreeGB = 0 não dispara disk_low (sem dados de disco)', async () => {
      dbMock.getAllMachines.mockReturnValue([machine({ last_metrics: JSON.stringify({ diskFreeGB: 0 }) })]);
      dbMock.getAlerts.mockReturnValue(rule('disk_low', 5));
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'disk_low' }));
    });
  });

  // ── master switch (alerts.offlineEnabled = false) — dashboard ────────────
  describe('master switch — fireAlert (dashboard)', () => {
    it('offline: sem broadcast "alert", mas machine:offline continua', async () => {
      setupModule({ emailEnabled: true, offlineEnabled: false });
      dbMock.getMachinesStale.mockReturnValue([{
        id: 'mach-off', hostname: 'PC-OFF', display_name: 'PC Desligado',
        location: 'Loja', last_seen: '2026-07-10T20:00:00Z', online_since: null,
      }]);
      await alertEngine.checkAll();

      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.anything());
      expect(broadcastMock).toHaveBeenCalledWith('machine:offline', expect.anything());
      expect(dbMock.setMachineStatus).toHaveBeenCalledWith('mach-off', 'offline');
    });

    it('cpu_high: não dispara mesmo com regra habilitada', async () => {
      setupModule({ offlineEnabled: false });
      dbMock.getAllMachines.mockReturnValue([{
        id: 'mach-cpu', hostname: 'PC-CPU', status: 'online',
        last_metrics: JSON.stringify({ cpuPct: 99, cpuTempC: 0, diskFreeGB: 100 }),
      }]);
      dbMock.getAlerts.mockReturnValue([{ enabled: 1, type: 'cpu_high', threshold: 80, duration_mins: 0 }]);
      await alertEngine.checkAll();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'cpu_high' }));
    });

    it('flag ausente (default) — alertas continuam funcionando normalmente', async () => {
      setupModule({});
      dbMock.getMachinesStale.mockReturnValue([{
        id: 'mach-def', hostname: 'PC-DEF', display_name: 'PC Default',
        location: 'Loja', last_seen: '2026-07-10T20:00:00Z', online_since: null,
      }]);
      await alertEngine.checkAll();
      expect(broadcastMock).toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'offline' }));
    });
  });

  // ── master switch (alerts.offlineEnabled = false) — email/Teams ──────────
  describe('master switch — email (DR overdue / WoL BIOS)', () => {
    it('DR overdue — não envia email nem fireAlert', async () => {
      setupModule({ emailEnabled: true, offlineEnabled: false });
      dbMock.getMachinesDRDue.mockReturnValue([{
        id: 'mach-dr', display_name: 'PC DR', hostname: 'PC-DR',
        location: 'Loja', dr_last_ok: null,
      }]);
      await alertEngine.checkAll();
      expect(sendMailMock).not.toHaveBeenCalled();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'dr_overdue' }));
    });

    it('WoL BIOS needed — não envia email nem fireAlert', async () => {
      setupModule({ emailEnabled: true, offlineEnabled: false });
      jest.useFakeTimers().setSystemTime(new Date('2026-07-10T21:00:00Z'));
      dbMock.getMachinesWolTesting.mockReturnValue([{
        id: 'mach-wol', hostname: 'PC-WOL', display_name: 'PC WoL',
        location: 'Loja', status: 'offline', motherboard: 'ASUS ROG',
      }]);
      await alertEngine.checkAll();
      expect(sendMailMock).not.toHaveBeenCalled();
      expect(broadcastMock).not.toHaveBeenCalledWith('alert', expect.objectContaining({ type: 'wol_bios_needed' }));
    });
  });

  // ── clearOfflineCooldown ──────────────────────────────────────────────────
  describe('clearOfflineCooldown', () => {
    it('é exportado como função', async () => {
      expect(typeof alertEngine.clearOfflineCooldown).toBe('function');
    });

    it('não lança exceção para machineId inexistente no cooldown', async () => {
      expect(() => alertEngine.clearOfflineCooldown('nao-existe')).not.toThrow();
    });
  });

  // ── leader guard (não é líder → checkAll não faz nada) ───────────────────
  describe('checkAll — leader guard', () => {
    it('nao roda quando nao e o lider', async () => {
      setupModule({ isLeader: false });
      dbMock.getMachinesStale.mockReturnValue([{
        id: 'mach-guard', hostname: 'PC-GUARD', display_name: 'PC Guard',
        location: 'Loja', last_seen: '2026-07-10T20:00:00Z', online_since: null,
      }]);

      await alertEngine.checkAll();

      expect(dbMock.getMachinesStale).not.toHaveBeenCalled();
      expect(dbMock.setMachineStatus).not.toHaveBeenCalled();
      expect(broadcastMock).not.toHaveBeenCalled();
    });
  });

  // ── start / stop ──────────────────────────────────────────────────────────
  describe('start / stop', () => {
    it('start não lança exceção', async () => {
      jest.useFakeTimers();
      expect(() => alertEngine.start()).not.toThrow();
    });

    it('stop não lança exceção mesmo sem start prévio', async () => {
      expect(() => alertEngine.stop()).not.toThrow();
    });

    it('stop após start não lança exceção', async () => {
      jest.useFakeTimers();
      alertEngine.start();
      expect(() => alertEngine.stop()).not.toThrow();
    });
  });
});
