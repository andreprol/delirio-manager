package main

import (
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// windowsService implementa a interface svc.Handler do Windows SCM.
type windowsService struct{}

// recoveryActions e a politica de restart automatico em falha, compartilhada
// entre installService() (instalacao nova) e ensureServiceRecovery() (self-heal
// a cada start, pra maquinas ja instaladas antes dessa config existir ou que a
// perderam por algum motivo -- visto ao vivo 06/12/2026 na AUXILIAR-ASS: servico
// parado com saida limpa 0x0, sem crash, e sem restart automatico).
func recoveryActions() []mgr.RecoveryAction {
	return []mgr.RecoveryAction{
		{Type: mgr.ServiceRestart, Delay: 5000},  // 5s
		{Type: mgr.ServiceRestart, Delay: 10000}, // 10s
		{Type: mgr.ServiceRestart, Delay: 30000}, // 30s
	}
}

// ensureServiceRecovery reaplica a politica de recovery (restart em falha) no
// proprio servico a cada start. Idempotente e best-effort: nunca bloqueia nem
// derruba a inicializacao do agente, so loga se falhar.
func ensureServiceRecovery() {
	m, err := mgr.Connect()
	if err != nil {
		logError("Recovery: falha ao conectar ao SCM: " + err.Error())
		return
	}
	defer m.Disconnect() //nolint:errcheck

	s, err := m.OpenService(ServiceName)
	if err != nil {
		logError("Recovery: servico nao encontrado: " + err.Error())
		return
	}
	defer s.Close()

	if err := s.SetRecoveryActions(recoveryActions(), 86400); err != nil { // reset contador apos 1 dia
		logError("Recovery: falha ao configurar recovery actions: " + err.Error())
	}

	// Sem isso, restart automatico so dispara se o processo encerrar sem
	// reportar SERVICE_STOPPED (crash de verdade). Com o flag, tambem
	// dispara se o servico parar sozinho com saida diferente de zero.
	if err := s.SetRecoveryActionsOnNonCrashFailures(true); err != nil {
		logError("Recovery: falha ao configurar flag non-crash: " + err.Error())
	}
}

func (ws *windowsService) Execute(args []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}

	a := newAgent()
	if err := a.start(); err != nil {
		logError("Falha ao iniciar agente: " + err.Error())
		return false, 1
	}

	status <- svc.Status{
		State:   svc.Running,
		Accepts: svc.AcceptStop | svc.AcceptShutdown,
	}

	// Assincrono, depois de Running: SCM pode estar ocupado (concorrencia com
	// outra instalacao/uninstall), e isso nunca deve atrasar o start reportado
	// ao Windows (achado em code review 06/12/2026).
	go ensureServiceRecovery()

	logInfo("DelirioAgent v" + Version + " iniciado.")

	for c := range req {
		switch c.Cmd {
		case svc.Stop, svc.Shutdown:
			status <- svc.Status{State: svc.StopPending}
			a.stop()
			logInfo("DelirioAgent parado.")
			return false, 0
		case svc.Interrogate:
			status <- c.CurrentStatus
		}
	}

	return false, 0
}
