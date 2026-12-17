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
)

// Marcador passado ao relançar elevado; evita loop se o runas não elevar de fato.
const elevatedMarker = "--elevado"

const title = "PC do Escritório"

func box(text string, flags uint32) {
	t, _ := windows.UTF16PtrFromString(title)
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
	if err := validateConfig(serverURL, linkURL); err != nil {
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

	box("Vou instalar o acesso ao seu PC do Escritório. Pode levar uns minutos.", windows.MB_OK|windows.MB_ICONINFORMATION)

	pf, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		pf = `C:\Program Files`
	}
	desk, err := windows.KnownFolderPath(windows.FOLDERID_PublicDesktop, 0)
	if err != nil {
		box("Não consegui terminar a instalação (achar a área de trabalho). Chame o André.", windows.MB_OK|windows.MB_ICONERROR)
		os.Exit(1)
	}
	cfg := Config{
		ServerURL:  serverURL,
		LinkURL:    linkURL,
		InstallDir: filepath.Join(pf, "DelirioAgent"),
		DesktopDir: desk,
		TempDir:    os.TempDir(),
		Sleep:      time.Sleep,
	}
	if err := runInstall(realRunner{}, cfg); err != nil {
		step := err.Error()
		if se, ok := err.(*stepError); ok {
			step = se.Step
		}
		box(fmt.Sprintf("Não consegui terminar a instalação (%s). Chame o André.", step), windows.MB_OK|windows.MB_ICONERROR)
		os.Exit(1)
	}
	box("Pronto! Use o atalho PC do Escritório na área de trabalho.", windows.MB_OK|windows.MB_ICONINFORMATION)
}
