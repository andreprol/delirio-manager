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
			err := validateConfig(c.server, c.link, false)
			if (err != nil) != c.wantErr {
				t.Fatalf("err=%v wantErr=%v", err, c.wantErr)
			}
		})
	}
}

func TestValidateConfigAgentOnly(t *testing.T) {
	if err := validateConfig(srv, "", true); err != nil {
		t.Fatalf("só agente sem link deveria passar: %v", err)
	}
	if err := validateConfig(srv, link, true); err == nil {
		t.Fatal("só agente com link é build errado, deveria falhar")
	}
	if err := validateConfig("http://x.com", "", true); err == nil {
		t.Fatal("http deveria falhar")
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
	registerIn  string // pasta onde o "agente" grava config.json ao instalar (vazio = não cadastra)
	machines    string // corpo de /api/machines; vazio = lista só com "OUTRO-PC"
	versionJSON string // corpo de /api/update/version; vazio = sha256 correto de "exe"
}

func sysExe(name string) string { return systemExe(name) }

func (f *fakeRunner) Run(name string, args ...string) error {
	c := "run:" + name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, c)
	if strings.HasSuffix(c, " -install") {
		f.installed = true
		if f.registerIn != "" {
			_ = os.WriteFile(filepath.Join(f.registerIn, "config.json"), []byte(`{"machineId":"novo","token":"t"}`), 0o600)
		}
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
	if strings.HasSuffix(url, "/api/machines") {
		body := f.machines
		if body == "" {
			body = `[{"hostname":"OUTRO-PC"}]`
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
		Hostname:   "PC-TESTE",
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
		"download:" + srv + "/api/machines",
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

// Nome repetido faria o servidor juntar os dois PCs no mesmo cadastro
// (registerMachine casa por hostname, sem diferenciar maiúsculas).
func TestRunInstallDuplicateNameStopsBeforeInstalling(t *testing.T) {
	cfg := testCfg(t)
	cfg.Hostname = "bruno"
	f := &fakeRunner{machines: `[{"hostname":"Bruno"},{"hostname":"KIONE-CASA"}]`}
	err := runInstall(f, cfg)
	var dup *duplicateNameError
	if !errors.As(err, &dup) || dup.Hostname != "bruno" {
		t.Fatalf("esperava duplicateNameError, got %v", err)
	}
	for _, c := range f.calls {
		if strings.HasPrefix(c, "run:") || strings.HasPrefix(c, "svc:") {
			t.Fatalf("nao devia tocar em nada: %v", f.calls)
		}
	}
	if _, e := os.Stat(cfg.InstallDir); e == nil {
		t.Fatal("pasta do agente nao devia existir")
	}
}

func TestRunInstallSimilarNameIsAllowed(t *testing.T) {
	cfg := testCfg(t)
	cfg.Hostname = "Bruno-Casa"
	if err := runInstall(&fakeRunner{machines: `[{"hostname":"Bruno"}]`}, cfg); err != nil {
		t.Fatal(err)
	}
}

// Reinstalar no PC já cadastrado: o nome dele está na lista e tem que passar.
func TestRunInstallReinstallSkipsNameCheck(t *testing.T) {
	cfg := testCfg(t)
	cfg.Hostname = "Bruno-Casa"
	os.MkdirAll(cfg.InstallDir, 0o755)
	os.WriteFile(filepath.Join(cfg.InstallDir, "config.json"), []byte(`{"machineId":"abc","token":"t"}`), 0o600)
	if err := runInstall(&fakeRunner{machines: `[{"id":"abc","hostname":"BRUNO-CASA"}]`}, cfg); err != nil {
		t.Fatal(err)
	}
}

// config.json sem token = nunca se cadastrou; não vale como reinstalação.
func TestRunInstallUnregisteredConfigStillChecksName(t *testing.T) {
	cfg := testCfg(t)
	cfg.Hostname = "Bruno"
	os.MkdirAll(cfg.InstallDir, 0o755)
	os.WriteFile(filepath.Join(cfg.InstallDir, "config.json"), []byte(`{"machineId":"abc","token":""}`), 0o600)
	var dup *duplicateNameError
	if err := runInstall(&fakeRunner{machines: `[{"hostname":"Bruno"}]`}, cfg); !errors.As(err, &dup) {
		t.Fatalf("got %v", err)
	}
}

func TestRunInstallNameCheckFailsClosed(t *testing.T) {
	for name, f := range map[string]*fakeRunner{
		"sem resposta":  {failOn: "download:" + srv + "/api/machines"},
		"json quebrado": {machines: `{"error":"x"}`},
		"lista vazia":   {machines: `[]`},
	} {
		t.Run(name, func(t *testing.T) {
			err := runInstall(f, testCfg(t))
			if err == nil || !strings.Contains(err.Error(), "nome do computador") {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestRunInstallAgentOnlyCreatesNoShortcut(t *testing.T) {
	cfg := testCfg(t)
	cfg.LinkURL, cfg.AgentOnly = "", true
	if err := runInstall(&fakeRunner{registerIn: cfg.InstallDir}, cfg); err != nil {
		t.Fatal(err)
	}
	if _, e := os.Stat(filepath.Join(cfg.InstallDir, agentExeName)); e != nil {
		t.Fatal("agente devia estar instalado")
	}
	if _, e := os.Stat(filepath.Join(cfg.DesktopDir, shortcutName)); e == nil {
		t.Fatal("so agente nao cria atalho")
	}
}

// Serviço rodando não basta: sem o token gravado, o PC não está no painel.
func TestRunInstallAgentOnlyFailsWhenNotRegistered(t *testing.T) {
	cfg := testCfg(t)
	cfg.LinkURL, cfg.AgentOnly = "", true
	err := runInstall(&fakeRunner{}, cfg)
	if err == nil || !strings.Contains(err.Error(), "cadastrar no Delirio Manager") {
		t.Fatalf("got %v", err)
	}
}

func TestCheckNameLocalRegistration(t *testing.T) {
	const list = `[{"id":"abc","hostname":"Bruno"},{"id":"def","hostname":"KIONE-CASA"}]`
	cases := []struct{ name, host, config, want string }{
		{"id apagado do servidor e nome em uso", "Bruno", `{"machineId":"sumiu","token":"t"}`, "já existe um cadastro"},
		{"disco clonado de outro PC", "Bruno-Casa", `{"machineId":"abc","token":"t"}`, `usa o cadastro de "Bruno"`},
		{"config ilegível", "Bruno-Casa", `{quebrado`, "ilegível"},
		{"id apagado e nome livre", "Bruno-Casa", `{"machineId":"sumiu","token":"t"}`, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			cfg := testCfg(t)
			cfg.Hostname = c.host
			os.MkdirAll(cfg.InstallDir, 0o755)
			os.WriteFile(filepath.Join(cfg.InstallDir, "config.json"), []byte(c.config), 0o600)
			err := checkNameIsFree(&fakeRunner{machines: list}, cfg, cfg.TempDir)
			if c.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("got %v want %q", err, c.want)
			}
		})
	}
}
