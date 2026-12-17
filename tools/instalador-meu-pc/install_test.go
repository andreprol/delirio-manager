package main

import (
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
	calls      []string
	failOn     string // prefixo da chamada que falha
	running    bool
	svcPolls   int
	downloaded map[string]string
}

func (f *fakeRunner) Run(name string, args ...string) error {
	c := "run:" + name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, c)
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
	return os.WriteFile(dest, []byte("exe"), 0o644)
}

func (f *fakeRunner) ServiceRunning(name string) (bool, error) {
	f.calls = append(f.calls, "svc:"+name)
	f.svcPolls++
	// primeira consulta (espera parar) devolve parado; a final devolve f.running
	if f.svcPolls == 1 {
		return false, nil
	}
	return f.running, nil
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
	os.MkdirAll(cfg.DesktopDir, 0o755)
	f := &fakeRunner{running: true}
	if err := runInstall(f, cfg); err != nil {
		t.Fatal(err)
	}
	exe := filepath.Join(cfg.InstallDir, "delirio-agent.exe")
	want := []string{
		"download:" + srv + "/health",
		"run:sc stop DelirioAgent",
		"svc:DelirioAgent",
		"run:taskkill /F /IM delirio-agent.exe",
		"download:" + srv + "/downloads/delirio-agent.exe",
		"run:" + exe + " -server " + srv,
		"run:" + exe + " -install",
		"svc:DelirioAgent",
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
}

func TestRunInstallTwice(t *testing.T) {
	cfg := testCfg(t)
	os.MkdirAll(cfg.DesktopDir, 0o755)
	for i := 0; i < 2; i++ {
		f := &fakeRunner{running: true}
		if err := runInstall(f, cfg); err != nil {
			t.Fatalf("rodada %d: %v", i, err)
		}
	}
}

func TestRunInstallDownloadFails(t *testing.T) {
	cfg := testCfg(t)
	f := &fakeRunner{running: true, failOn: "download:" + srv + "/downloads"}
	err := runInstall(f, cfg)
	if err == nil || !strings.Contains(err.Error(), "baixar o agente") {
		t.Fatalf("erro esperado citando o passo, got %v", err)
	}
	for _, c := range f.calls {
		if strings.Contains(c, "-install") {
			t.Fatalf("nao devia instalar: %v", f.calls)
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
	f := &fakeRunner{running: false}
	err := runInstall(f, cfg)
	if err == nil || !strings.Contains(err.Error(), "serviço") {
		t.Fatalf("got %v", err)
	}
	if _, e := os.Stat(filepath.Join(cfg.DesktopDir, "PC do Escritório.url")); e == nil {
		t.Fatal("atalho nao devia ser criado")
	}
}
