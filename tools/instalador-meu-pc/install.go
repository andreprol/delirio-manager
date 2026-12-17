package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	serviceName  = "DelirioAgent"
	agentExeName = "delirio-agent.exe"
	shortcutName = "PC do Escritório.url"
)

// Config reúne tudo que runInstall precisa; os caminhos são injetáveis para teste.
type Config struct {
	ServerURL  string
	LinkURL    string
	InstallDir string // ex.: C:\Program Files\DelirioAgent
	DesktopDir string // Área de Trabalho Pública
	TempDir    string
	Sleep      func(time.Duration)
}

// Runner isola tudo que toca o sistema (processos, rede, serviços).
type Runner interface {
	Run(name string, args ...string) error
	Download(url, dest string) error
	ServiceRunning(name string) (bool, error)
}

// stepError diz em qual passo a instalação parou (vai na mensagem pra Kione).
type stepError struct {
	Step string
	Err  error
}

func (e *stepError) Error() string { return fmt.Sprintf("%s: %v", e.Step, e.Err) }
func (e *stepError) Unwrap() error { return e.Err }

func validateConfig(serverURL, linkURL string) error {
	if !strings.HasPrefix(serverURL, "https://") || len(serverURL) <= len("https://") {
		return fmt.Errorf("servidor precisa começar com https://")
	}
	if strings.HasSuffix(serverURL, "/") {
		return fmt.Errorf("servidor não pode terminar com /")
	}
	prefix := serverURL + "/meu-pc/#t="
	if !strings.HasPrefix(linkURL, "https://") || !strings.HasPrefix(linkURL, prefix) || len(linkURL) == len(prefix) {
		return fmt.Errorf("link precisa ser %s<token>", prefix)
	}
	return nil
}

func shortcutContent(linkURL string) string {
	return "[InternetShortcut]\r\nURL=" + linkURL + "\r\n"
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// stopOldAgent para o serviço (se existir) e espera o processo sair,
// espelhando o passo 2 do /install.ps1 do servidor.
func stopOldAgent(r Runner, cfg Config) {
	_ = r.Run("sc", "stop", serviceName) // "não existe" é normal em instalação nova
	for i := 0; i < 30; i++ {
		running, err := r.ServiceRunning(serviceName)
		if err != nil || !running {
			break
		}
		cfg.Sleep(500 * time.Millisecond)
	}
	_ = r.Run("taskkill", "/F", "/IM", agentExeName) // sobra de processo; falha = nada rodando
	cfg.Sleep(time.Second)
}

func runInstall(r Runner, cfg Config) error {
	if err := validateConfig(cfg.ServerURL, cfg.LinkURL); err != nil {
		return &stepError{"conferir a configuração", err}
	}

	health := filepath.Join(cfg.TempDir, "delirio-health.tmp")
	defer os.Remove(health)
	if err := r.Download(cfg.ServerURL+"/health", health); err != nil {
		return &stepError{"sem acesso à internet ou ao servidor", err}
	}

	stopOldAgent(r, cfg)

	tmpExe := filepath.Join(cfg.TempDir, "delirio-agent-novo.exe")
	defer os.Remove(tmpExe)
	if err := r.Download(cfg.ServerURL+"/downloads/"+agentExeName, tmpExe); err != nil {
		return &stepError{"baixar o agente", err}
	}

	if err := os.MkdirAll(cfg.InstallDir, 0o755); err != nil {
		return &stepError{"criar a pasta do agente", err}
	}
	exe := filepath.Join(cfg.InstallDir, agentExeName)
	if err := copyFile(tmpExe, exe); err != nil {
		return &stepError{"copiar o agente", err}
	}

	if err := r.Run(exe, "-server", cfg.ServerURL); err != nil {
		return &stepError{"configurar o agente", err}
	}
	if err := r.Run(exe, "-install"); err != nil {
		return &stepError{"instalar o serviço", err}
	}

	cfg.Sleep(4 * time.Second)
	running, err := r.ServiceRunning(serviceName)
	if err != nil || !running {
		if err == nil {
			err = fmt.Errorf("serviço parado")
		}
		return &stepError{"o serviço não iniciou", err}
	}

	if err := os.MkdirAll(cfg.DesktopDir, 0o755); err != nil {
		return &stepError{"criar o atalho", err}
	}
	if err := os.WriteFile(filepath.Join(cfg.DesktopDir, shortcutName), []byte(shortcutContent(cfg.LinkURL)), 0o644); err != nil {
		return &stepError{"criar o atalho", err}
	}
	return nil
}
