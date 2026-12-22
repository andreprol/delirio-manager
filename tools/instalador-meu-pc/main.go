//go:build windows

package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// Preenchidas pelo build.ps1 via -ldflags -X.
var (
	serverURL string
	linkURL   string
	agentOnly string // "1" = só o agente, sem atalho nem link
)

// Marcador passado ao relançar elevado; evita loop se o runas não elevar de fato.
const elevatedMarker = "--elevado"

// texts são as mensagens que mudam conforme o tipo de instalador.
type texts struct{ title, start, done string }

func textsFor(onlyAgent bool) texts {
	if onlyAgent {
		return texts{
			title: "Delirio Manager",
			start: "Vou instalar o Delirio Manager neste computador. Pode levar uns minutos.",
			done:  "Pronto! Este computador já está no Delirio Manager. Avise o André.",
		}
	}
	return texts{
		title: "PC do Escritório",
		start: "Vou instalar o acesso ao seu PC do Escritório. Pode levar uns minutos.",
		done:  "Pronto! Use o atalho PC do Escritório na área de trabalho.",
	}
}

func failureText(err error) string {
	var dup *duplicateNameError
	if errors.As(err, &dup) {
		return fmt.Sprintf("Nada foi instalado. Já existe um cadastro com o nome %q no Delirio Manager (outro computador, ou este antes de ser formatado). Chame o André.", dup.Hostname)
	}
	step := err.Error()
	if se, ok := err.(*stepError); ok {
		step = se.Step
	}
	return fmt.Sprintf("Não consegui terminar a instalação (%s). Chame o André.", step)
}

func box(text string, flags uint32) {
	t, _ := windows.UTF16PtrFromString(textsFor(agentOnly == "1").title)
	m, _ := windows.UTF16PtrFromString(text)
	windows.MessageBox(0, m, t, flags)
}

type realRunner struct{}

func (realRunner) Run(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Run()
}

func (realRunner) Download(url, dest string) error {
	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	f, err := os.Create(dest)
	if err != nil {
		return err
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

func (realRunner) ServiceState(name string) (ServiceState, error) {
	m, err := mgr.Connect()
	if err != nil {
		return StateOther, err
	}
	defer m.Disconnect()
	s, err := m.OpenService(name)
	if err != nil {
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return StateNotInstalled, nil
		}
		return StateOther, err
	}
	defer s.Close()
	st, err := s.Query()
	if err != nil {
		return StateOther, err
	}
	switch st.State {
	case svc.Running:
		return StateRunning, nil
	case svc.Stopped:
		return StateStopped, nil
	case svc.StopPending:
		return StateStopPending, nil
	}
	return StateOther, nil
}

func elevated() bool { return windows.GetCurrentProcessToken().IsElevated() }

func relaunchAsAdmin() error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	verb, _ := windows.UTF16PtrFromString("runas")
	file, _ := windows.UTF16PtrFromString(exe)
	args, _ := windows.UTF16PtrFromString(elevatedMarker)
	return windows.ShellExecute(0, verb, file, args, nil, windows.SW_NORMAL)
}

func main() {
	onlyAgent := agentOnly == "1"
	msg := textsFor(onlyAgent)
	if err := validateConfig(serverURL, linkURL, onlyAgent); err != nil {
		box("Este instalador está incompleto. Chame o André.", windows.MB_OK|windows.MB_ICONERROR)
		os.Exit(1)
	}
	if !elevated() {
		if len(os.Args) > 1 && os.Args[1] == elevatedMarker {
			box("Não consegui pedir permissão de administrador. Chame o André.", windows.MB_OK|windows.MB_ICONERROR)
			os.Exit(1)
		}
		if err := relaunchAsAdmin(); err != nil {
			box("Não consegui pedir permissão para instalar. Chame o André.", windows.MB_OK|windows.MB_ICONERROR)
			os.Exit(1)
		}
		return
	}

	box(msg.start, windows.MB_OK|windows.MB_ICONINFORMATION)

	pf, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		pf = `C:\Program Files`
	}
	desk, err := windows.KnownFolderPath(windows.FOLDERID_PublicDesktop, 0)
	if err != nil {
		box("Não consegui terminar a instalação (achar a área de trabalho). Chame o André.", windows.MB_OK|windows.MB_ICONERROR)
		os.Exit(1)
	}
	// Mesma fonte que o agente usa pra se identificar no servidor.
	host, err := os.Hostname()
	if err != nil {
		box("Não consegui descobrir o nome deste computador. Chame o André.", windows.MB_OK|windows.MB_ICONERROR)
		os.Exit(1)
	}
	cfg := Config{
		ServerURL:  serverURL,
		LinkURL:    linkURL,
		AgentOnly:  onlyAgent,
		Hostname:   host,
		InstallDir: filepath.Join(pf, "DelirioAgent"),
		DesktopDir: desk,
		TempDir:    os.TempDir(),
		Sleep:      time.Sleep,
	}
	if err := runInstall(realRunner{}, cfg); err != nil {
		box(failureText(err), windows.MB_OK|windows.MB_ICONERROR)
		os.Exit(1)
	}
	box(msg.done, windows.MB_OK|windows.MB_ICONINFORMATION)
}
