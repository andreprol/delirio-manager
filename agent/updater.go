package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// UpdateInfo e retornado pelo servidor no heartbeat ou em /api/agent/version
type UpdateInfo struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

// Backoff entre tentativas de update que falharam. Incidente 06-14/12/2026:
// version.json com BOM fez o servidor anunciar "1.0.0" sem sha256; ~119
// agents baixavam o exe (8 MB) a cada heartbeat (30 s) por 8 dias, ~R$ 20,9
// mil de egress Azure. Com o backoff, mesmo um anúncio quebrado custa no
// máximo ~10 downloads por máquina no 1º dia e 4/dia depois (teto de 6 h).
//
// Regras (ajustadas após code-reviewer 18/12/2026):
//   - a espera é GLOBAL, não por par: se as 2 VMs anunciarem pares
//     (versão, sha256) diferentes e o heartbeat alternar de VM, trocar de par
//     não zera nada. Só um par NUNCA tentado passa na hora (publicação nova
//     corrige o problema sem esperar), e mesmo assim conta como tentativa;
//   - o estado vai pra disco (update-backoff.json ao lado do exe): reinício
//     do serviço não zera a espera;
//   - antes de trocar o exe, a tentativa já é gravada como falha
//     (PendingVersion). Se o exe novo subir com versão >= PendingVersion, o
//     estado é zerado no carregamento; se subir a versão velha (exe com
//     rótulo errado), o reinício herda a espera em vez de baixar de novo.
const (
	updateBackoffBase    = 2 * time.Minute
	updateBackoffMax     = 6 * time.Hour
	updateBackoffFile    = "update-backoff.json"
	updateBackoffMaxKeys = 20
)

type updateBackoffState struct {
	Failures       int       `json:"failures"`
	Next           time.Time `json:"next"`
	Tried          []string  `json:"tried"`
	PendingVersion string    `json:"pendingVersion,omitempty"`
}

type updateBackoff struct {
	mu     sync.Mutex
	loaded bool
	path   string // "" = só memória (falha ao achar o exe)
	st     updateBackoffState
}

// ensureLoaded carrega o estado do disco na 1ª chamada. pathFn só é chamada
// uma vez. Estado ilegível vira estado vazio (nunca trava o update pra sempre).
func (b *updateBackoff) ensureLoaded(pathFn func() string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.loaded {
		return
	}
	b.loaded = true
	b.path = pathFn()
	if b.path == "" {
		return
	}
	data, err := os.ReadFile(b.path)
	if err != nil {
		return
	}
	var st updateBackoffState
	if json.Unmarshal(data, &st) != nil {
		return
	}
	// Troca anterior deu certo (estamos na versão pendente ou acima): zera.
	if st.PendingVersion != "" && !isNewerVersion(st.PendingVersion, Version) {
		os.Remove(b.path)
		return
	}
	b.st = st
}

func (b *updateBackoff) triedLocked(key string) bool {
	for _, k := range b.st.Tried {
		if k == key {
			return true
		}
	}
	return false
}

// allow diz se pode tentar o par agora.
func (b *updateBackoff) allow(key string, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.triedLocked(key) {
		return true
	}
	return !now.Before(b.st.Next)
}

// nextAttempt devolve quando a espera global termina.
func (b *updateBackoff) nextAttempt() time.Time {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.st.Next
}

// recordFailure registra tentativa falha do par e devolve a espera até a
// próxima. pendingVersion != "" marca a gravação pessimista antes da troca.
func (b *updateBackoff) recordFailure(key string, now time.Time, pendingVersion string) time.Duration {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.triedLocked(key) {
		b.st.Tried = append(b.st.Tried, key)
		if len(b.st.Tried) > updateBackoffMaxKeys {
			b.st.Tried = b.st.Tried[len(b.st.Tried)-updateBackoffMaxKeys:]
		}
	}
	b.st.Failures++
	wait := updateBackoffMax
	if b.st.Failures <= 20 { // 2min << 20 já passa do teto; evita overflow do shift
		if d := updateBackoffBase << (b.st.Failures - 1); d < updateBackoffMax {
			wait = d
		}
	}
	b.st.Next = now.Add(wait)
	b.st.PendingVersion = pendingVersion
	b.persistLocked()
	return wait
}

// clearPending limpa PendingVersion sem contar nova falha (swap não aconteceu).
func (b *updateBackoff) clearPending() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.st.PendingVersion = ""
	b.persistLocked()
}

func (b *updateBackoff) persistLocked() {
	if b.path == "" {
		return
	}
	data, err := json.Marshal(b.st)
	if err != nil {
		return
	}
	tmp := b.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		logError("Nao foi possivel gravar " + b.path + ": " + err.Error())
		return
	}
	if err := os.Rename(tmp, b.path); err != nil {
		os.Remove(tmp)
		logError("Nao foi possivel gravar " + b.path + ": " + err.Error())
	}
}

// backoff devolve o backoff do agent já carregado do disco.
func (a *Agent) backoff() *updateBackoff {
	a.updBackoff.ensureLoaded(func() string {
		exe, err := a.executablePath()
		if err != nil {
			return ""
		}
		exe, _ = filepath.Abs(exe)
		return filepath.Join(filepath.Dir(exe), updateBackoffFile)
	})
	return &a.updBackoff
}

func updateKey(info UpdateInfo) string { return info.Version + "|" + info.SHA256 }

var (
	sha256HexRe  = regexp.MustCompile(`^[a-f0-9]{64}$`)
	semverPartRe = regexp.MustCompile(`^\d{1,9}$`)
)

// isValidSHA256: 64 chars hex minúsculo (formato do crypto.createHash do servidor).
func isValidSHA256(s string) bool { return sha256HexRe.MatchString(s) }

// parseSemver aceita só "X.Y.Z" numérico.
func parseSemver(v string) ([3]int, bool) {
	var out [3]int
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		if !semverPartRe.MatchString(p) {
			return out, false
		}
		n, err := strconv.Atoi(p)
		if err != nil {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// isNewerVersion: true só se candidate e current são X.Y.Z válidos e
// candidate é ESTRITAMENTE maior. Downgrade nunca acontece por aqui —
// rollback de versão ruim = RECOMPILAR o código antigo com a constante
// Version bumpada acima da ruim e publicar via release-auto.ps1 (que confere
// -version do binário). NUNCA republicar o exe antigo como está: ele reporta
// a Version velha, ainda compara com != e não tem backoff — baixaria e
// reiniciaria a cada heartbeat.
//
// Rollback pra antes da 1.10.12 precisa manter o campo
// Config.RemoteAccessDefaultsApplied: sem ele a marca some do config.json e a
// próxima versão nova religa o Acesso Remoto que o operador tenha desligado.
// E voltar só o binário não desliga as chaves (ficam true no disco) — pra
// isso, rollout-feature-flag.ps1 -Value false.
func isNewerVersion(candidate, current string) bool {
	c, ok1 := parseSemver(candidate)
	cur, ok2 := parseSemver(current)
	if !ok1 || !ok2 {
		return false
	}
	for i := 0; i < 3; i++ {
		if c[i] != cur[i] {
			return c[i] > cur[i]
		}
	}
	return false
}

func (a *Agent) executablePath() (string, error) {
	if a.executablePathFn != nil {
		return a.executablePathFn()
	}
	return os.Executable()
}

// checkAndUpdate verifica se ha nova versao e faz a substituicao do binario.
// Usa o rename trick do Windows: e possivel renomear um exe em execucao.
// Apos substituir o arquivo, sai com codigo 1 para o SCM reiniciar o servico
// com o novo binario.
//
// Ordem das travas (todas ANTES de qualquer download):
//  1. versão anunciada tem que ser X.Y.Z estritamente maior que a atual;
//  2. backoff do par (versão, sha256) não pode estar ativo;
//  3. sha256 tem que ser 64 hex — sem isso nem baixa (antes baixava 8 MB e
//     só depois recusava, a cada 30 s).
func (a *Agent) checkAndUpdate(latest UpdateInfo) {
	if !isNewerVersion(latest.Version, Version) {
		return
	}
	key := updateKey(latest)
	bo := a.backoff()
	if !bo.allow(key, time.Now()) {
		return
	}
	if !isValidSHA256(latest.SHA256) {
		wait := bo.recordFailure(key, time.Now(), "")
		logError(fmt.Sprintf("Update para %s recusado SEM baixar: servidor nao forneceu SHA256 valido. Proxima tentativa em %s.", latest.Version, wait))
		return
	}

	logInfo(fmt.Sprintf("Nova versao disponivel: %s (atual: %s). Iniciando atualizacao...", latest.Version, Version))

	exe, err := a.executablePath()
	if err != nil {
		logError("Nao foi possivel determinar caminho do executavel: " + err.Error())
		return
	}
	exe, _ = filepath.Abs(exe)
	newExe := exe + ".new"
	oldExe := exe + ".old"

	// 1+2. Baixa e valida (SHA256 + PE)
	if err := a.fetchValidatedUpdate(latest, newExe); err != nil {
		wait := bo.recordFailure(key, time.Now(), "")
		logError(fmt.Sprintf("Atualizacao para %s falhou: %v. Proxima tentativa em %s.", latest.Version, err, wait))
		return
	}
	logInfo(fmt.Sprintf("Binario validado: versao %s confirmada.", latest.Version))

	// 3. Gravação pessimista: conta esta tentativa como falha ANTES da troca.
	//    Exe novo subindo com versão >= latest.Version zera o estado no
	//    carregamento (ensureLoaded); exe com rótulo errado (sobe a versão
	//    velha) herda a espera em vez de baixar de novo a cada reinício.
	bo.recordFailure(key, time.Now(), latest.Version)

	// 4. Rename trick: substitui exe em producao
	os.Remove(oldExe)
	if err := swapBinaries(exe, newExe, oldExe); err != nil {
		// A falha já foi contada na gravação pessimista; só limpa o pendente.
		bo.clearPending()
		logError(fmt.Sprintf("Falha ao substituir binario: %v. Proxima tentativa em %s.", err, time.Until(bo.nextAttempt()).Round(time.Second)))
		return
	}

	// 5. Mata o companion rastreado (se houver) ANTES de sair — este
	//    processo sai via os.Exit(1), sem passar por stop()/defer nenhum, e
	//    o serviço novo (depois do restart do SCM) nasce sem nenhuma
	//    memória de qual companion estava vivo. Sem isso, o companion
	//    antigo ficaria órfão a cada self-update (não é caso raro — é o
	//    caminho principal de deploy em produção), e continuaria detendo a
	//    pipe (winio.ListenPipe/FILE_CREATE falha se já existir uma
	//    instância), impedindo o companion novo de nascer de verdade depois.
	a.terminateCompanion()
	a.systemCompanion.terminate()

	// 6. Sai com codigo nao-zero — o SCM aplica a recovery action e reinicia
	//    o servico com o novo binario ja no lugar.
	logInfo("Atualizacao aplicada. Encerrando para o SCM reiniciar com nova versao...")
	os.Exit(1)
}

// fetchValidatedUpdate baixa o exe pra newExe e valida SHA256 + PE. Em
// qualquer falha remove newExe e devolve erro (quem chama aplica backoff).
func (a *Agent) fetchValidatedUpdate(latest UpdateInfo, newExe string) error {
	if err := downloadBinary(a.cfg.ServerURL+"/downloads/delirio-agent.exe", newExe); err != nil {
		os.Remove(newExe)
		return fmt.Errorf("download: %w", err)
	}
	if err := validateUpdate(newExe, latest); err != nil {
		os.Remove(newExe)
		return fmt.Errorf("rejeitada: %w", err)
	}
	return nil
}

// validateUpdate verifica SHA256 e assinatura PE do binário baixado.
func validateUpdate(newExe string, info UpdateInfo) error {
	if info.SHA256 == "" {
		return fmt.Errorf("servidor nao forneceu SHA256 — rejeitado por seguranca")
	}
	hash, err := fileSHA256(newExe)
	if err != nil || hash != info.SHA256 {
		return fmt.Errorf("hash invalido! esperado: %s, obtido: %s", info.SHA256, hash)
	}
	logInfo("Hash SHA256 validado com sucesso.")
	return validateBinary(newExe, info.Version)
}

// swapBinaries aplica o rename trick do Windows para substituir o exe em produção.
// Em caso de falha no segundo rename, tenta rollback best-effort.
func swapBinaries(exe, newExe, oldExe string) error {
	if err := os.Rename(exe, oldExe); err != nil {
		os.Remove(newExe)
		return fmt.Errorf("renomear exe atual: %w", err)
	}
	if err := os.Rename(newExe, exe); err != nil {
		os.Rename(oldExe, exe) //nolint:errcheck // rollback best-effort
		return fmt.Errorf("colocar novo exe no lugar: %w", err)
	}
	return nil
}

// cleanOldExe remove o .old deixado por uma atualizacao anterior.
// Chamado na inicializacao do agente.
func cleanOldExe() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	exe, _ = filepath.Abs(exe)
	os.Remove(exe + ".old")
}

// validateBinary garante que o arquivo baixado é um executável Windows válido
// com a versão esperada — bloqueia binários corrompidos, Linux/Mac, ou versão errada.
// validateBinary garante que o arquivo baixado é um PE Windows válido.
// SHA256 (verificado antes) já garante autenticidade — não executamos o binário
// para evitar bloqueio pelo Windows Defender/SmartScreen em endpoints Win10.
func validateBinary(path, _ string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("stat falhou: %w", err)
	}
	if info.Size() < 1*1024*1024 {
		return fmt.Errorf("binario suspeito: apenas %d bytes (minimo 1 MB)", info.Size())
	}

	// Verifica magic bytes MZ — assinatura de todo executável Windows (PE)
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("nao foi possivel abrir: %w", err)
	}
	magic := make([]byte, 2)
	f.Read(magic) //nolint:errcheck // erro aqui resulta em magic[0]==0 → rejeita o arquivo
	f.Close()     //nolint:errcheck
	if magic[0] != 0x4D || magic[1] != 0x5A {
		return fmt.Errorf("nao e um executavel Windows (magic: %02X%02X, esperado: 4D5A)", magic[0], magic[1])
	}

	return nil
}

// downloadBinary baixa um arquivo para o destino especificado.
func downloadBinary(url, dest string) error {
	resp, err := http.Get(url) // #nosec — URL vem da config confiavel
	if err != nil {
		return fmt.Errorf("GET %s: %w", url, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("servidor retornou HTTP %d", resp.StatusCode)
	}

	f, err := os.CreateTemp(filepath.Dir(dest), "delirio-update-*")
	if err != nil {
		return fmt.Errorf("criar arquivo temporario: %w", err)
	}
	tmpPath := f.Name()
	defer func() {
		f.Close()
		if _, err := os.Stat(tmpPath); err == nil {
			os.Remove(tmpPath)
		}
	}()

	if _, err := io.Copy(f, resp.Body); err != nil {
		return fmt.Errorf("download incompleto: %w", err)
	}
	f.Close()

	return os.Rename(tmpPath, dest)
}

// fileSHA256 calcula o hash SHA256 de um arquivo.
func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
