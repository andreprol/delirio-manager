package main

// Travas contra loop de auto-update (incidente 06-14/12/2026): version.json
// com BOM fez o servidor anunciar "1.0.0" sem sha256 e ~119 agents baixaram
// o exe de 8 MB a cada 30 s por 8 dias (~R$ 20,9 mil de egress Azure).
// Estes testes travam: sem sha256 válido não baixa; versão menor/igual não
// baixa; falha repetida do mesmo (versão, sha256) espera com backoff.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// versionWithPatch devolve Version com o patch somado de delta (pode ser negativo).
func versionWithPatch(t *testing.T, delta int) string {
	t.Helper()
	v, ok := parseSemver(Version)
	if !ok {
		t.Fatalf("Version %q nao e X.Y.Z", Version)
	}
	return fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2]+delta)
}

func TestIsNewerVersion(t *testing.T) {
	cases := []struct {
		candidate, current string
		want               bool
	}{
		{"1.10.11", "1.10.10", true},
		{"1.11.0", "1.10.10", true},
		{"2.0.0", "1.10.10", true},
		{"1.10.10", "1.10.10", false}, // igual
		{"1.10.9", "1.10.10", false},  // menor
		{"1.9.99", "1.10.10", false},  // comparação numérica, não de string
		{"1.0.0", "1.10.10", false},   // o fallback do incidente
		{"", "1.10.10", false},
		{"1.10", "1.10.10", false},
		{"1.10.11.1", "1.10.10", false},
		{"v1.10.11", "1.10.10", false},
		{"1.10.-1", "1.10.10", false},
		{"1.10.+11", "1.10.10", false},
		{"1.10.x", "1.10.10", false},
		{"1.10.-0", "1.10.10", false},
		{"1.10. 11", "1.10.10", false},
		{"1.10.11", "dev", false}, // versão atual inválida: nunca atualiza
	}
	for _, c := range cases {
		t.Run(c.candidate+"_vs_"+c.current, func(t *testing.T) {
			if got := isNewerVersion(c.candidate, c.current); got != c.want {
				t.Errorf("isNewerVersion(%q, %q) = %v, want %v", c.candidate, c.current, got, c.want)
			}
		})
	}
}

func TestIsValidSHA256(t *testing.T) {
	cases := []struct {
		in   string
		want bool
	}{
		{strings.Repeat("a", 64), true},
		{"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", true},
		{"", false},
		{strings.Repeat("a", 63), false},
		{strings.Repeat("a", 65), false},
		{strings.Repeat("A", 64), false}, // servidor manda minúsculo; fileSHA256 compara exato
		{strings.Repeat("g", 64), false},
		{" " + strings.Repeat("a", 63), false},
	}
	for _, c := range cases {
		if got := isValidSHA256(c.in); got != c.want {
			t.Errorf("isValidSHA256(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

func TestUpdateBackoff(t *testing.T) {
	t0 := time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)

	t.Run("dobra a cada falha ate o teto de 6h", func(t *testing.T) {
		var b updateBackoff
		want := []time.Duration{
			2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 16 * time.Minute,
			32 * time.Minute, 64 * time.Minute, 128 * time.Minute, 256 * time.Minute,
			6 * time.Hour, 6 * time.Hour,
		}
		for i, w := range want {
			if got := b.recordFailure("k", t0, ""); got != w {
				t.Fatalf("falha %d: espera %s, want %s", i+1, got, w)
			}
		}
		for i := 0; i < 100; i++ { // muitas falhas: sem overflow, fica no teto
			if got := b.recordFailure("k", t0, ""); got != updateBackoffMax {
				t.Fatalf("falha extra %d: espera %s, want %s", i, got, updateBackoffMax)
			}
		}
	})

	t.Run("bloqueia antes do prazo e libera depois", func(t *testing.T) {
		var b updateBackoff
		if !b.allow("k", t0) {
			t.Fatal("sem falha nenhuma deveria liberar")
		}
		b.recordFailure("k", t0, "") // espera 2 min
		if b.allow("k", t0.Add(time.Minute)) {
			t.Error("1 min depois ainda deveria bloquear")
		}
		if !b.allow("k", t0.Add(2*time.Minute)) {
			t.Error("2 min depois deveria liberar")
		}
	})

	t.Run("par nunca tentado libera na hora mas NAO zera o contador", func(t *testing.T) {
		var b updateBackoff
		for i := 0; i < 5; i++ {
			b.recordFailure("1.10.11|aaa", t0, "")
		}
		if !b.allow("1.10.11|bbb", t0) {
			t.Error("par nunca tentado deveria liberar na hora")
		}
		if got := b.recordFailure("1.10.11|bbb", t0, ""); got != 64*time.Minute {
			t.Errorf("6a falha (par novo): espera %s, want 64m (contador global)", got)
		}
	})

	t.Run("2 VMs alternando pares diferentes: espera global vale pros dois", func(t *testing.T) {
		var b updateBackoff
		b.recordFailure("1.10.11|aaa", t0, "") // VM1
		b.recordFailure("1.10.11|bbb", t0, "") // VM2
		later := t0.Add(time.Minute)
		if b.allow("1.10.11|aaa", later) || b.allow("1.10.11|bbb", later) {
			t.Error("alternar entre pares ja tentados nao pode furar a espera")
		}
	})

	t.Run("lista de pares tentados tem teto", func(t *testing.T) {
		var b updateBackoff
		for i := 0; i < 50; i++ {
			b.recordFailure(fmt.Sprintf("k%d", i), t0, "")
		}
		if len(b.st.Tried) != updateBackoffMaxKeys {
			t.Errorf("tried=%d, want %d", len(b.st.Tried), updateBackoffMaxKeys)
		}
	})
}

func TestUpdateBackoff_PersisteEmDisco(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, updateBackoffFile)
	now := time.Now()
	key := versionWithPatch(t, 1) + "|" + strings.Repeat("a", 64)

	t.Run("reinicio herda a espera", func(t *testing.T) {
		var b1 updateBackoff
		b1.ensureLoaded(func() string { return path })
		b1.recordFailure(key, now, "")

		var b2 updateBackoff // processo novo
		b2.ensureLoaded(func() string { return path })
		if b2.allow(key, now.Add(time.Minute)) {
			t.Error("apos reinicio a espera deveria continuar valendo")
		}
	})

	t.Run("troca pendente com exe de rotulo errado: reinicio na versao velha herda a espera", func(t *testing.T) {
		os.Remove(path)
		var b1 updateBackoff
		b1.ensureLoaded(func() string { return path })
		b1.recordFailure(key, now, versionWithPatch(t, 1)) // gravação pessimista antes do swap

		var b2 updateBackoff // subiu de novo a versão atual (Version < pendente)
		b2.ensureLoaded(func() string { return path })
		if b2.allow(key, now.Add(time.Minute)) {
			t.Error("exe com rotulo errado nao pode gerar download a cada reinicio")
		}
	})

	t.Run("troca pendente que deu certo zera o estado", func(t *testing.T) {
		os.Remove(path)
		var b1 updateBackoff
		b1.ensureLoaded(func() string { return path })
		b1.recordFailure(key, now, Version) // processo novo já está nessa versão

		var b2 updateBackoff
		b2.ensureLoaded(func() string { return path })
		if !b2.allow(key, now) || b2.st.Failures != 0 {
			t.Errorf("estado deveria ter sido zerado (failures=%d)", b2.st.Failures)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("arquivo deveria ter sido apagado (err=%v)", err)
		}
	})

	t.Run("arquivo corrompido vira estado vazio", func(t *testing.T) {
		if err := os.WriteFile(path, []byte("{ lixo"), 0644); err != nil {
			t.Fatal(err)
		}
		var b updateBackoff
		b.ensureLoaded(func() string { return path })
		if !b.allow(key, now) {
			t.Error("arquivo corrompido nao pode travar o update")
		}
	})
}

// updateTestAgent monta um Agent apontando pra um servidor de teste que conta
// quantas vezes o exe foi baixado. executablePathFn aponta pra um arquivo em
// TempDir: nenhum teste aqui chega perto do binário de teste real.
func updateTestAgent(t *testing.T, body []byte) (*Agent, *atomic.Int32, string) {
	t.Helper()
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/downloads/delirio-agent.exe" {
			hits.Add(1)
		}
		w.WriteHeader(http.StatusOK)
		w.Write(body)
	}))
	t.Cleanup(srv.Close)

	exe := filepath.Join(t.TempDir(), "delirio-agent.exe")
	if err := os.WriteFile(exe, []byte("exe atual"), 0644); err != nil {
		t.Fatal(err)
	}
	a := &Agent{
		cfg:              &Config{ServerURL: srv.URL},
		executablePathFn: func() (string, error) { return exe, nil },
	}
	return a, &hits, exe
}

func fakePE(size int) []byte {
	b := make([]byte, size)
	b[0], b[1] = 0x4D, 0x5A
	return b
}

func TestCheckAndUpdate_NaoBaixaSemMotivo(t *testing.T) {

	cases := []struct {
		name string
		info func(t *testing.T) UpdateInfo
	}{
		{"sha256 vazio (cenario do incidente)", func(t *testing.T) UpdateInfo {
			return UpdateInfo{Version: versionWithPatch(t, 1), SHA256: ""}
		}},
		{"sha256 malformado", func(t *testing.T) UpdateInfo {
			return UpdateInfo{Version: versionWithPatch(t, 1), SHA256: "abc"}
		}},
		{"versao 1.0.0 (fallback do incidente)", func(t *testing.T) UpdateInfo {
			return UpdateInfo{Version: "1.0.0", SHA256: strings.Repeat("a", 64)}
		}},
		{"versao igual a atual", func(t *testing.T) UpdateInfo {
			return UpdateInfo{Version: Version, SHA256: strings.Repeat("a", 64)}
		}},
		{"versao menor que a atual", func(t *testing.T) UpdateInfo {
			return UpdateInfo{Version: versionWithPatch(t, -1), SHA256: strings.Repeat("a", 64)}
		}},
		{"versao vazia", func(t *testing.T) UpdateInfo {
			return UpdateInfo{Version: "", SHA256: strings.Repeat("a", 64)}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			a, hits, exe := updateTestAgent(t, fakePE(2*1024*1024))
			info := c.info(t)
			// Simula ~1h de heartbeats (120 x 30 s): nenhum download.
			for i := 0; i < 120; i++ {
				a.checkAndUpdate(info)
			}
			if n := hits.Load(); n != 0 {
				t.Errorf("baixou o exe %d vez(es), want 0", n)
			}
			if _, err := os.Stat(exe + ".new"); !os.IsNotExist(err) {
				t.Errorf(".new nao deveria existir (err=%v)", err)
			}
		})
	}
}

func TestCheckAndUpdate_ShaDivergenteAplicaBackoff(t *testing.T) {
	a, hits, exe := updateTestAgent(t, fakePE(2*1024*1024))
	info := UpdateInfo{Version: versionWithPatch(t, 1), SHA256: strings.Repeat("a", 64)} // não bate com o corpo

	// 1a tentativa baixa e recusa (hash diferente).
	a.checkAndUpdate(info)
	if n := hits.Load(); n != 1 {
		t.Fatalf("1a tentativa: %d downloads, want 1", n)
	}
	if _, err := os.Stat(exe + ".new"); !os.IsNotExist(err) {
		t.Errorf(".new deveria ter sido apagado apos recusa (err=%v)", err)
	}
	got, _ := os.ReadFile(exe)
	if string(got) != "exe atual" {
		t.Error("exe atual nao pode ser tocado quando a validacao falha")
	}

	// Heartbeats seguintes dentro da janela de backoff: nenhum download novo.
	for i := 0; i < 50; i++ {
		a.checkAndUpdate(info)
	}
	if n := hits.Load(); n != 1 {
		t.Fatalf("dentro do backoff: %d downloads, want 1", n)
	}

	// Prazo vencido: tenta de novo (1 download) e a espera seguinte dobra.
	a.updBackoff.mu.Lock()
	a.updBackoff.st.Next = time.Now().Add(-time.Second)
	a.updBackoff.mu.Unlock()
	a.checkAndUpdate(info)
	if n := hits.Load(); n != 2 {
		t.Fatalf("apos o prazo: %d downloads, want 2", n)
	}
	a.updBackoff.mu.Lock()
	failures, wait := a.updBackoff.st.Failures, time.Until(a.updBackoff.st.Next)
	a.updBackoff.mu.Unlock()
	if failures != 2 || wait < 3*time.Minute || wait > 4*time.Minute {
		t.Errorf("apos 2 falhas: failures=%d espera=%s, want 2 e ~4min", failures, wait)
	}

	// Publicação nova (sha256 nunca tentado) tenta na hora...
	other := UpdateInfo{Version: info.Version, SHA256: strings.Repeat("b", 64)}
	a.checkAndUpdate(other)
	if n := hits.Load(); n != 3 {
		t.Errorf("sha256 novo: %d downloads, want 3", n)
	}
	// ...mas alternar entre os 2 pares (2 VMs divergentes) não fura a espera.
	for i := 0; i < 50; i++ {
		a.checkAndUpdate(info)
		a.checkAndUpdate(other)
	}
	if n := hits.Load(); n != 3 {
		t.Errorf("alternando pares: %d downloads, want 3", n)
	}
	// Estado ficou no disco, ao lado do exe.
	if _, err := os.Stat(filepath.Join(filepath.Dir(exe), updateBackoffFile)); err != nil {
		t.Errorf("%s deveria existir ao lado do exe: %v", updateBackoffFile, err)
	}
}

func TestFetchValidatedUpdate_HashCorreto(t *testing.T) {
	body := fakePE(2 * 1024 * 1024)
	h := sha256.Sum256(body)
	a, hits, exe := updateTestAgent(t, body)
	newExe := exe + ".new"
	err := a.fetchValidatedUpdate(UpdateInfo{Version: versionWithPatch(t, 1), SHA256: hex.EncodeToString(h[:])}, newExe)
	if err != nil {
		t.Fatalf("fetchValidatedUpdate: %v", err)
	}
	if hits.Load() != 1 {
		t.Errorf("downloads = %d, want 1", hits.Load())
	}
	if _, err := os.Stat(newExe); err != nil {
		t.Errorf(".new deveria existir apos validacao ok: %v", err)
	}
}

func TestHandleUpdate_Travas(t *testing.T) {
	cmd := func(version, sha string) Command {
		p, _ := json.Marshal(map[string]string{"version": version, "sha256": sha})
		return Command{ID: "c1", Type: "update", Params: p}
	}

	t.Run("versao menor e ignorada sem baixar", func(t *testing.T) {
		a, hits, _ := updateTestAgent(t, fakePE(2*1024*1024))
		out, err := a.handleUpdate(cmd(versionWithPatch(t, -1), strings.Repeat("a", 64)))
		if err != nil || !strings.Contains(out, "ignorado") {
			t.Errorf("out=%q err=%v, want 'ignorado' sem erro", out, err)
		}
		time.Sleep(50 * time.Millisecond)
		if hits.Load() != 0 {
			t.Errorf("downloads = %d, want 0", hits.Load())
		}
	})

	t.Run("backoff ativo responde adiado sem baixar", func(t *testing.T) {
		a, hits, _ := updateTestAgent(t, fakePE(2*1024*1024))
		info := UpdateInfo{Version: versionWithPatch(t, 1), SHA256: strings.Repeat("d", 64)}
		a.backoff().recordFailure(updateKey(info), time.Now(), "")
		out, err := a.handleUpdate(cmd(info.Version, info.SHA256))
		if err != nil || !strings.Contains(out, "adiado") {
			t.Errorf("out=%q err=%v, want 'adiado'", out, err)
		}
		time.Sleep(50 * time.Millisecond)
		if hits.Load() != 0 {
			t.Errorf("downloads = %d, want 0", hits.Load())
		}
	})

	t.Run("sha256 vazio e recusado sem baixar", func(t *testing.T) {
		a, hits, _ := updateTestAgent(t, fakePE(2*1024*1024))
		_, err := a.handleUpdate(cmd(versionWithPatch(t, 1), ""))
		if err == nil || !strings.Contains(err.Error(), "sha256") {
			t.Errorf("err=%v, want erro de sha256", err)
		}
		time.Sleep(50 * time.Millisecond)
		if hits.Load() != 0 {
			t.Errorf("downloads = %d, want 0", hits.Load())
		}
	})
}

func TestCheckAndUpdate_ServidorFalhandoAplicaBackoff(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)
	exe := filepath.Join(t.TempDir(), "delirio-agent.exe")
	a := &Agent{
		cfg:              &Config{ServerURL: srv.URL},
		executablePathFn: func() (string, error) { return exe, nil },
	}
	info := UpdateInfo{Version: versionWithPatch(t, 1), SHA256: strings.Repeat("c", 64)}
	for i := 0; i < 60; i++ { // ~30 min de heartbeats
		a.checkAndUpdate(info)
	}
	if n := hits.Load(); n != 1 {
		t.Errorf("servidor com HTTP 500: %d tentativas de download, want 1 (backoff)", n)
	}
	if _, err := os.Stat(exe + ".new"); !os.IsNotExist(err) {
		t.Errorf(".new nao deveria existir (err=%v)", err)
	}
}
