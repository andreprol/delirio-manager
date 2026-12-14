package main

import (
	"errors"
	"fmt"

	"golang.org/x/sys/windows"
)

// Servicos do IPBan SaaS (produto separado, instalado so em algumas maquinas).
// O agent apenas LE o estado deles pra exibir o selo "IPBan OK/OFF" no card --
// nunca liga, para ou reconfigura nada.
const (
	ipbanServiceName   = "IPBan"
	ipbanCompanionName = "IPBanCompanion"
	ipbanStateRunning  = "running"
	ipbanStateStopped  = "stopped"
	ipbanStateAbsent   = "absent"
)

// IPBanStatus e o campo "ipban" do heartbeat.
type IPBanStatus struct {
	IPBan     string `json:"ipban"`
	Companion string `json:"companion"`
}

// errIPBanStateUnknown: consulta falhou ou servico em transicao (START/STOP
// PENDING) -- nesses casos o campo e omitido do heartbeat e o servidor
// mantem o ultimo estado conhecido, em vez de piscar um "IPBan OFF" falso.
var errIPBanStateUnknown = errors.New("estado do servico indeterminado")

// queryIPBanServicesFn e injetavel nos testes: devolve o estado de cada nome,
// na mesma ordem, ou erro se qualquer um for indeterminado.
var queryIPBanServicesFn = queryWindowsServiceStates

// queryWindowsServiceStates abre o SCM uma vez e consulta cada servico com o
// acesso minimo (SC_MANAGER_CONNECT + SERVICE_QUERY_STATUS) -- mgr.Connect e
// mgr.OpenService pedem ALL_ACCESS e falham fora de processo elevado. Usa a
// API do SCM direto (sem sc.exe, sem depender do idioma do Windows).
func queryWindowsServiceStates(names ...string) ([]string, error) {
	scm, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return nil, fmt.Errorf("OpenSCManager: %w", err)
	}
	defer windows.CloseServiceHandle(scm) //nolint:errcheck

	states := make([]string, 0, len(names))
	for _, name := range names {
		st, err := queryOneServiceState(scm, name)
		if err != nil {
			return nil, err
		}
		states = append(states, st)
	}
	return states, nil
}

func queryOneServiceState(scm windows.Handle, name string) (string, error) {
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return "", err
	}
	h, err := windows.OpenService(scm, namePtr, windows.SERVICE_QUERY_STATUS)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return ipbanStateAbsent, nil
		}
		return "", fmt.Errorf("OpenService %s: %w", name, err)
	}
	defer windows.CloseServiceHandle(h) //nolint:errcheck

	var st windows.SERVICE_STATUS
	if err := windows.QueryServiceStatus(h, &st); err != nil {
		return "", fmt.Errorf("QueryServiceStatus %s: %w", name, err)
	}
	switch st.CurrentState {
	case windows.SERVICE_RUNNING:
		return ipbanStateRunning, nil
	case windows.SERVICE_STOPPED, windows.SERVICE_PAUSED:
		return ipbanStateStopped, nil
	default: // START/STOP/CONTINUE/PAUSE_PENDING
		return "", errIPBanStateUnknown
	}
}

// collectIPBanStatus devolve o estado dos dois servicos (inclusive "absent",
// pra que uma desinstalacao limpe o selo no servidor) ou nil quando a consulta
// e indeterminada -- nil omite o campo e o servidor mantem o ultimo estado.
func collectIPBanStatus() *IPBanStatus {
	states, err := queryIPBanServicesFn(ipbanServiceName, ipbanCompanionName)
	if err != nil || len(states) != 2 {
		return nil
	}
	return &IPBanStatus{IPBan: states[0], Companion: states[1]}
}
