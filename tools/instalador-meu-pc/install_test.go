package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	srv  = "https://dt-manager.brazilsouth.cloudapp.azure.com"
	link = srv + "/meu-pc/#t=teste"
)

func TestValidateConfig(t *testing.T) {
	cases := []struct {
		name, server, link string
		wantErr            bool
	}{
		{"ok", srv, link, false},
		{"servidor http", "http://x.com", "http://x.com/meu-pc/#t=a", true},
		{"link http", srv, "http://dt-manager.brazilsouth.cloudapp.azure.com/meu-pc/#t=a", true},
		{"link de outro host", srv, "https://evil.example.com/meu-pc/#t=a", true},
		{"link sem token", srv, srv + "/meu-pc/#t=", true},
		{"link sem caminho", srv, srv, true},
		{"vazio", "", "", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := validateConfig(c.server, c.link)
			if (err != nil) != c.wantErr {
				t.Fatalf("err=%v wantErr=%v", err, c.wantErr)
			}
		})
	}
}

func TestShortcutContent(t *testing.T) {
	want := "[InternetShortcut]\r\nURL=" + link + "\r\n"
	if got := shortcutContent(link); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

type fakeRunner struct {
	calls       []string
	failOn      string         // prefixo da chamada que falha
	stopSeq     []ServiceState // estados devolvidos antes do -install (vazio = Stopped)
	startSeq    []ServiceState // estados devolvidos depois do -install (vazio = Running)
	installed   bool
	versionJSON string // corpo de /api/update/version; vazio = sha256 correto de "exe"
}

func sysExe(name string) string { return systemExe(name) }

func (f *fakeRunner) Run(name string, args ...string) error {
	c := "run:" + name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, c)
	if strings.HasSuffix(c, " -install") {
		f.installed = true
	}
	if f.failOn != "" && strings.HasPrefix(c, f.failOn) {
		return errors.New("falhou")
	}
	return nil
}

func (f *fakeRunner) Download(url, dest string) error {
	c := "download:" + url
	f.calls = append(f.calls, c)
	if f.failOn != "" && strings.HasPrefix(c, f.failOn) {
		return errors.New("falhou")
	}
	if strings.HasSuffix(url, "/api/update/version") {
		body := f.versionJSON
		if body == "" {
			sum := sha256.Sum256([]byte("exe"))
			body = `{"version":"1.0.0","sha256":"` + hex.EncodeToString(sum[:]) + `"}`
		}
		return os.WriteFile(dest, []byte(body), 0o644)
	}
	return os.WriteFile(dest, []byte("exe"), 0o644)
}

func (f *fakeRunner) ServiceState(name string) (ServiceState, error) {
	f.calls = append(f.calls, "svc:"+name)
	seq, def := &f.stopSeq, StateStopped
	if f.installed {
		seq, def = &f.startSeq, StateRunning
	}
	if len(*seq) == 0 {
		return def, nil
	}
	st := (*seq)[0]
	*seq = (*seq)[1:]
	return st, nil
}

func testCfg(t *testing.T) Config {
	d := t.TempDir()
	return Config{
		ServerURL:  srv,
		LinkURL:    link,
		InstallDir: filepath.Join(d, "DelirioAgent"),
		DesktopDir: filepath.Join(d, "desk"),
		TempDir:    d,
		Sleep:      func(time.Duration) {},
	}
}

func TestRunInstallOrder(t *testing.T) {
	cfg := testCfg(t)
	f := &fakeRunner{
		stopSeq:  []ServiceState{StateRunning, StateStopPending, StateStopped},
		startSeq: []ServiceState{StateOther, StateRunning},
	}
	if err := runInstall(f, cfg); err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(cfg.InstallDir, "delirio-agent.exe")
	want := []string{
		"download:" + srv + "/health",
		"download:" + srv + "/downloads/delirio-agent.exe",
		"download:" + srv + "/api/update/version",
		"run:" + sysExe("sc.exe") + " stop DelirioAgent",
		"svc:DelirioAgent", // Running
		"svc:DelirioAgent", // StopPending: ainda espera
		"svc:DelirioAgent", // Stopped
		"run:" + exe + " -server " + srv,
		"run:" + exe + " -install",
		"svc:DelirioAgent", // Other
		"svc:DelirioAgent", // Running
	}
	if strings.Join(f.calls, "\n") != strings.Join(want, "\n") {
		t.Fatalf("ordem errada:\n%s\nwant:\n%s", strings.Join(f.calls, "\n"), strings.Join(want, "\n"))
	}
	if b, err := os.ReadFile(exe); err != nil || string(b) != "exe" {
		t.Fatalf("exe nao copiado: %v", err)
	}
	b, err := os.ReadFile(filepath.Join(cfg.DesktopDir, "PC do Escritório.url"))
	if err != nil || string(b) != shortcutContent(link) {
		t.Fatalf("atalho errado: %q %v", b, err)
	}
	entries, _ := os.ReadDir(cfg.TempDir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "meu-pc-") {
			t.Fatalf("pasta temporaria nao removida: %s", e.Name())
		}
	}
}

func TestStopWaitTimeoutKillsProcess(t *testing.T) {
	cfg := testCfg(t)
	stuck := make([]ServiceState, 100)
	for i := range stuck {
		stuck[i] = StateStopPending
	}
	f := &fakeRunner{stopSeq: stuck}
	if err := runInstall(f, cfg); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join(f.calls, "\n"), "run:"+sysExe("taskkill.exe")+" /F /IM delirio-agent.exe") {
		t.Fatal("deveria matar o processo depois do prazo")
	}
}

func TestRunInstallNoTaskkillWhenStopsInTime(t *testing.T) {
	cfg := testCfg(t)
	f := &fakeRunner{stopSeq: []ServiceState{StateStopPending, StateStopPending, StateNotInstalled}}
	if err := runInstall(f, cfg); err != nil {
		t.Fatal(err)
	}
	for _, c := range f.calls {
		if strings.Contains(c, "taskkill") {
			t.Fatalf("nao devia matar: %v", f.calls)
		}
	}
}

func TestRunInstallTwice(t *testing.T) {
	cfg := testCfg(t)
	os.MkdirAll(cfg.DesktopDir, 0o755)
	for i := 0; i < 2; i++ {
		f := &fakeRunner{}
		if err := runInstall(f, cfg); err != nil {
			t.Fatalf("rodada %d: %v", i, err)
		}
	}
}

func TestRunInstallDownloadFails(t *testing.T) {
	cfg := testCfg(t)
	f := &fakeRunner{failOn: "download:" + srv + "/downloads"}
	err := runInstall(f, cfg)
	if err == nil || !strings.Contains(err.Error(), "baixar o agente") {
		t.Fatalf("erro esperado citando o passo, got %v", err)
	}
	for _, c := range f.calls {
		if strings.Contains(c, "-install") || strings.Contains(c, "sc.exe") || strings.HasPrefix(c, "svc:") {
			t.Fatalf("nao devia parar nem instalar: %v", f.calls)
		}
	}
}

func TestRunInstallHealthFails(t *testing.T) {
	cfg := testCfg(t)
	f := &fakeRunner{failOn: "download:" + srv + "/health"}
	err := runInstall(f, cfg)
	if err == nil || !strings.Contains(err.Error(), "internet") {
		t.Fatalf("got %v", err)
	}
	if len(f.calls) != 1 {
		t.Fatalf("nada mais devia rodar: %v", f.calls)
	}
}

func TestRunInstallServiceNotRunning(t *testing.T) {
	cfg := testCfg(t)
	os.MkdirAll(cfg.DesktopDir, 0o755)
	stuck := make([]ServiceState, 100)
	for i := range stuck {
		stuck[i] = StateStopped
	}
	f := &fakeRunner{startSeq: stuck}
	err := runInstall(f, cfg)
	if err == nil || !strings.Contains(err.Error(), "serviço") {
		t.Fatalf("got %v", err)
	}
	if _, e := os.Stat(filepath.Join(cfg.DesktopDir, "PC do Escritório.url")); e == nil {
		t.Fatal("atalho nao devia ser criado")
	}
}

func TestSystemExeUsesSystemRoot(t *testing.T) {
	t.Setenv("SystemRoot", `D:\Win`)
	if got, want := systemExe("sc.exe"), filepath.Join(`D:\Win`, "System32", "sc.exe"); got != want {
		t.Fatalf("got %q want %q", got, want)
	}
	t.Setenv("SystemRoot", "")
	if got, want := systemExe("sc.exe"), filepath.Join(`C:\Windows`, "System32", "sc.exe"); got != want {
		t.Fatalf("fallback: got %q want %q", got, want)
	}
}

func TestRunInstallSHAMismatchStopsBeforeTouchingAgent(t *testing.T) {
	cfg := testCfg(t)
	f := &fakeRunner{versionJSON: `{"version":"1.0.0","sha256":"` + strings.Repeat("0", 64) + `"}`}
	err := runInstall(f, cfg)
	if err == nil || !strings.Contains(err.Error(), "conferir o agente") {
		t.Fatalf("got %v", err)
	}
	for _, c := range f.calls {
		if strings.HasPrefix(c, "run:") || strings.HasPrefix(c, "svc:") {
			t.Fatalf("nao devia parar nem instalar: %v", f.calls)
		}
	}
	if _, e := os.Stat(filepath.Join(cfg.InstallDir, "delirio-agent.exe")); e == nil {
		t.Fatal("exe nao devia ser instalado")
	}
}

func TestRunInstallEmptySHASkipsCheck(t *testing.T) {
	cfg := testCfg(t)
	os.MkdirAll(cfg.DesktopDir, 0o755)
	f := &fakeRunner{versionJSON: `{"version":"1.0.0","sha256":""}`}
	if err := runInstall(f, cfg); err != nil {
		t.Fatal(err)
	}
}

func TestRunInstallVersionFetchFailsStops(t *testing.T) {
	cfg := testCfg(t)
	f := &fakeRunner{failOn: "download:" + srv + "/api/update"}
	err := runInstall(f, cfg)
	if err == nil || !strings.Contains(err.Error(), "conferir o agente") {
		t.Fatalf("got %v", err)
	}
	for _, c := range f.calls {
		if strings.HasPrefix(c, "run:") {
			t.Fatalf("nao devia rodar nada: %v", f.calls)
		}
	}
}
