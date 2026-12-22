package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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
	AgentOnly  bool   // só o agente, sem o atalho "PC do Escritório"
	Hostname   string // nome deste PC, igual ao que o agente vai informar
	InstallDir string // ex.: C:\Program Files\DelirioAgent
	DesktopDir string // Área de Trabalho Pública
	TempDir    string
	Sleep      func(time.Duration)
}

// Runner isola tudo que toca o sistema (processos, rede, serviços).
type Runner interface {
	Run(name string, args ...string) error
	Download(url, dest string) error
	ServiceState(name string) (ServiceState, error)
}

// ServiceState é o estado do serviço visto pelo instalador.
type ServiceState int

const (
	StateNotInstalled ServiceState = iota
	StateStopped
	StateStopPending
	StateRunning
	StateOther // start pendente, pausado etc.
)

const (
	waitPolls     = 30  // 30 x 500ms = 15s
	registerPolls = 180 // 180 x 500ms = 90s
)

// stepError diz em qual passo a instalação parou (vai na mensagem pra Kione).
type stepError struct {
	Step string
	Err  error
}

func (e *stepError) Error() string { return fmt.Sprintf("%s: %v", e.Step, e.Err) }
func (e *stepError) Unwrap() error { return e.Err }

// duplicateNameError: já existe um cadastro com este nome no Delirio Manager.
type duplicateNameError struct{ Hostname string }

func (e *duplicateNameError) Error() string {
	return fmt.Sprintf("já existe um cadastro com o nome %q", e.Hostname)
}

func validateConfig(serverURL, linkURL string, agentOnly bool) error {
	if !strings.HasPrefix(serverURL, "https://") || len(serverURL) <= len("https://") {
		return fmt.Errorf("servidor precisa começar com https://")
	}
	if strings.HasSuffix(serverURL, "/") {
		return fmt.Errorf("servidor não pode terminar com /")
	}
	if agentOnly {
		if linkURL != "" {
			return fmt.Errorf("instalador só do agente não leva link")
		}
		return nil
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

// systemExe resolve um utilitário do Windows por caminho absoluto em System32
// (o instalador roda elevado: não depender do PATH evita sequestro por exe falso).
func systemExe(name string) string {
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	return filepath.Join(root, "System32", name)
}

// verifyAgentSHA confere o exe baixado contra o sha256 publicado em
// /api/update/version (o mesmo arquivo que /downloads/delirio-agent.exe serve).
// sha256 vazio no servidor = nada a conferir (não bloqueia).
func verifyAgentSHA(r Runner, cfg Config, work, exePath string) error {
	vpath := filepath.Join(work, "version.json")
	if err := r.Download(cfg.ServerURL+"/api/update/version", vpath); err != nil {
		return fmt.Errorf("não consegui ler a versão publicada: %w", err)
	}
	raw, err := os.ReadFile(vpath)
	if err != nil {
		return err
	}
	var info struct {
		SHA256 string `json:"sha256"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return fmt.Errorf("versão publicada ilegível: %w", err)
	}
	want := strings.ToLower(strings.TrimSpace(info.SHA256))
	if want == "" {
		return nil
	}
	data, err := os.ReadFile(exePath)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	if got := hex.EncodeToString(sum[:]); got != want {
		return fmt.Errorf("sha256 do agente baixado não confere")
	}
	return nil
}

// localRegistration lê o config.json do agente. id vazio = PC nunca se cadastrou
// (arquivo ausente ou sem token). Arquivo ilegível é erro: não dá pra saber quem é este PC.
func localRegistration(installDir string) (id string, err error) {
	raw, err := os.ReadFile(filepath.Join(installDir, "config.json"))
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var c struct {
		MachineID string `json:"machineId"`
		Token     string `json:"token"`
	}
	if err := json.Unmarshal(raw, &c); err != nil {
		return "", fmt.Errorf("config.json do agente ilegível: %w", err)
	}
	if c.Token == "" {
		return "", nil
	}
	return c.MachineID, nil
}

type registeredMachine struct {
	ID       string `json:"id"`
	Hostname string `json:"hostname"`
}

func listMachines(r Runner, cfg Config, work string) ([]registeredMachine, error) {
	path := filepath.Join(work, "machines.json")
	if err := r.Download(cfg.ServerURL+"/api/machines", path); err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var machines []registeredMachine
	if err := json.Unmarshal(raw, &machines); err != nil {
		return nil, fmt.Errorf("lista de computadores ilegível: %w", err)
	}
	if len(machines) == 0 {
		return nil, fmt.Errorf("lista de computadores vazia")
	}
	return machines, nil
}

// checkNameIsFree barra a instalação quando este PC assumiria o cadastro de outro. O
// servidor casa PC de id desconhecido pelo hostname (registerMachine). Na dúvida (sem
// resposta, lista ilegível ou vazia) também barra.
func checkNameIsFree(r Runner, cfg Config, work string) error {
	if cfg.Hostname == "" {
		return fmt.Errorf("nome deste PC desconhecido")
	}
	localID, err := localRegistration(cfg.InstallDir)
	if err != nil {
		return err
	}
	machines, err := listMachines(r, cfg, work)
	if err != nil {
		return err
	}
	nameTaken := false
	for _, m := range machines {
		if localID != "" && m.ID == localID {
			if strings.EqualFold(m.Hostname, cfg.Hostname) {
				return nil // reinstalação no mesmo PC
			}
			// Agente copiado de outro PC (disco clonado) ou PC renomeado.
			return fmt.Errorf("este PC usa o cadastro de %q", m.Hostname)
		}
		nameTaken = nameTaken || strings.EqualFold(m.Hostname, cfg.Hostname)
	}
	if nameTaken {
		return &duplicateNameError{cfg.Hostname}
	}
	return nil
}

// waitRegistered espera o agente gravar o token, sinal de que o servidor aceitou o cadastro.
func waitRegistered(cfg Config) error {
	for i := 0; i < registerPolls; i++ {
		if id, err := localRegistration(cfg.InstallDir); err == nil && id != "" {
			return nil
		}
		cfg.Sleep(500 * time.Millisecond)
	}
	return fmt.Errorf("o servidor não confirmou o cadastro")
}

// stopOldAgent para o serviço (se existir) e espera ele chegar em Stopped (ou não existir)
// por até 15s. Só mata o processo se estourar o prazo, para não matar no meio do stop
// (o serviço tem failure-restart e voltaria travando o exe).
func stopOldAgent(r Runner, cfg Config) {
	_ = r.Run(systemExe("sc.exe"), "stop", serviceName) // "não existe" é normal em instalação nova
	stopped := false
	for i := 0; i < waitPolls; i++ {
		st, err := r.ServiceState(serviceName)
		if err == nil && (st == StateStopped || st == StateNotInstalled) {
			stopped = true
			break
		}
		cfg.Sleep(500 * time.Millisecond)
	}
	if !stopped {
		_ = r.Run(systemExe("taskkill.exe"), "/F", "/IM", agentExeName)
	}
	cfg.Sleep(time.Second)
}

func runInstall(r Runner, cfg Config) error {
	if err := validateConfig(cfg.ServerURL, cfg.LinkURL, cfg.AgentOnly); err != nil {
		return &stepError{"conferir a configuração", err}
	}

	work, err := os.MkdirTemp(cfg.TempDir, "meu-pc-")
	if err != nil {
		return &stepError{"preparar a instalação", err}
	}
	defer os.RemoveAll(work)

	if err := r.Download(cfg.ServerURL+"/health", filepath.Join(work, "health.tmp")); err != nil {
		return &stepError{"sem acesso à internet ou ao servidor", err}
	}

	if err := checkNameIsFree(r, cfg, work); err != nil {
		return &stepError{"conferir o nome do computador", err}
	}

	// Baixa antes de parar o agente antigo: download falho não deixa o PC sem agente.
	tmpExe := filepath.Join(work, agentExeName)
	if err := r.Download(cfg.ServerURL+"/downloads/"+agentExeName, tmpExe); err != nil {
		return &stepError{"baixar o agente", err}
	}

	// Confere a integridade ANTES de parar o agente antigo (o novo roda como LocalSystem).
	if err := verifyAgentSHA(r, cfg, work, tmpExe); err != nil {
		return &stepError{"conferir o agente", err}
	}

	stopOldAgent(r, cfg)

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

	running := false
	for i := 0; i < waitPolls; i++ {
		if st, err := r.ServiceState(serviceName); err == nil && st == StateRunning {
			running = true
			break
		}
		cfg.Sleep(500 * time.Millisecond)
	}
	if !running {
		return &stepError{"o serviço não iniciou", fmt.Errorf("serviço não ficou em execução")}
	}

	if cfg.AgentOnly {
		if err := waitRegistered(cfg); err != nil {
			return &stepError{"cadastrar no Delirio Manager", err}
		}
		return nil
	}
	if err := os.MkdirAll(cfg.DesktopDir, 0o755); err != nil {
		return &stepError{"criar o atalho", err}
	}
	if err := os.WriteFile(filepath.Join(cfg.DesktopDir, shortcutName), []byte(shortcutContent(cfg.LinkURL)), 0o644); err != nil {
		return &stepError{"criar o atalho", err}
	}
	return nil
}
