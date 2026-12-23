package main

import (
	"encoding/json"
	"errors"
	"testing"
)

const (
	fakeMachineID = "00000000-0000-4000-8000-000000000001"
	fakeToken     = "00000000-0000-4000-8000-000000000002"
)

// diskConfig: config.json típico da frota na 1.10.11 (sem a marca nova).
func diskConfig(live, sessionZero, applied bool) *Config {
	return &Config{
		ServerURL:                   "https://servidor.example.test",
		MachineID:                   fakeMachineID,
		Token:                       fakeToken,
		IntervalSecs:                30,
		PollSecs:                    10,
		FeatureLiveAccess:           live,
		FeatureSessionZeroCapture:   sessionZero,
		RemoteAccessDefaultsApplied: applied,
	}
}

// serveConfigFile faz loadConfig ler cfg como se fosse o config.json, com o
// mesmo conteúdo no fake usado pela regravação.
func serveConfigFile(t *testing.T, cfg *Config) *fakeConfigStore {
	t.Helper()
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	swapReadFileFn(t, func(string) ([]byte, error) { return data, nil })
	store := &fakeConfigStore{diskCfg: cfg}
	swapConfigStore(t, store)
	return store
}

func TestLoadServiceConfig_LigaAcessoRemotoUmaVez(t *testing.T) {
	cases := []struct {
		name              string
		live, sessionZero bool
	}{
		{"chave nova desligada (maioria da frota)", true, false},
		{"as duas desligadas (máquina que ficou fora dos rollouts)", false, false},
		{"as duas já ligadas (AUXILIAR-ASS)", true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := serveConfigFile(t, diskConfig(tc.live, tc.sessionZero, false))

			cfg, err := loadServiceConfig()
			if err != nil {
				t.Fatalf("erro inesperado: %v", err)
			}
			for where, c := range map[string]*Config{"memória": cfg, "disco": store.saved} {
				if c == nil {
					t.Fatalf("%s: config não gravada", where)
				}
				if !c.FeatureLiveAccess || !c.FeatureSessionZeroCapture || !c.RemoteAccessDefaultsApplied {
					t.Errorf("%s: live=%v sessionZero=%v aplicado=%v, want tudo true",
						where, c.FeatureLiveAccess, c.FeatureSessionZeroCapture, c.RemoteAccessDefaultsApplied)
				}
				if c.MachineID != fakeMachineID || c.Token != fakeToken || c.PollSecs != 10 {
					t.Errorf("%s: identidade/intervalos mudaram: %+v", where, c)
				}
			}
		})
	}
}

// Depois de aplicado, o operador manda: chave desligada por script
// (toggle-feature-flag.ps1) continua desligada nos próximos starts.
func TestLoadServiceConfig_RespeitaDesligamentoManual(t *testing.T) {
	store := serveConfigFile(t, diskConfig(true, false, true))

	cfg, err := loadServiceConfig()
	if err != nil {
		t.Fatalf("erro inesperado: %v", err)
	}
	if cfg.FeatureSessionZeroCapture {
		t.Error("religou a chave que o operador desligou")
	}
	if store.saved != nil {
		t.Error("regravou config.json sem necessidade")
	}
}

// Leitura falhou = cfg é o padrão com identidade efêmera: gravar aqui
// trocaria a identidade real da máquina (incidente 15/11/2026).
func TestLoadServiceConfig_LeituraFalhouNaoGrava(t *testing.T) {
	swapReadFileFn(t, func(string) ([]byte, error) { return nil, errors.New("fake: arquivo travado") })
	store := &fakeConfigStore{diskCfg: diskConfig(true, false, false)}
	swapConfigStore(t, store)

	cfg, err := loadServiceConfig()
	if err == nil {
		t.Fatal("esperava o erro de leitura")
	}
	if store.saved != nil {
		t.Error("gravou config.json com a leitura falhando")
	}
	if cfg == nil || cfg.FeatureLiveAccess || cfg.FeatureSessionZeroCapture {
		t.Errorf("cfg em memória deveria seguir o padrão desligado: %+v", cfg)
	}
}

// Gravação falhou: a memória fica igual ao disco. O companion lê o disco,
// então ligar só no serviço deixaria os dois processos discordando.
func TestLoadServiceConfig_GravacaoFalhouNaoLigaSoNaMemoria(t *testing.T) {
	cases := []struct {
		name         string
		loadFailures int
	}{
		{"só a gravação falha", 0},
		{"releitura e gravação falham", diskReadRetries + 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := serveConfigFile(t, diskConfig(true, false, false))
			store.saveErr = errors.New("fake: disco cheio")
			store.loadFailures = tc.loadFailures

			cfg, err := loadServiceConfig()
			if err != nil {
				t.Fatalf("falha de gravação não pode impedir o agent de subir: %v", err)
			}
			if cfg.FeatureSessionZeroCapture || cfg.RemoteAccessDefaultsApplied {
				t.Errorf("ligou só na memória: sessionZero=%v aplicado=%v",
					cfg.FeatureSessionZeroCapture, cfg.RemoteAccessDefaultsApplied)
			}
		})
	}
}

// Edição externa entre a leitura e a gravação (ex.: rollout de pollSecs)
// não pode ser perdida.
func TestLoadServiceConfig_PreservaEdicaoExterna(t *testing.T) {
	store := serveConfigFile(t, diskConfig(true, false, false))
	edited := diskConfig(true, false, false)
	edited.PollSecs = 7
	store.diskCfg = edited

	if _, err := loadServiceConfig(); err != nil {
		t.Fatalf("erro inesperado: %v", err)
	}
	if store.saved == nil || store.saved.PollSecs != 7 {
		t.Errorf("edição externa perdida: %+v", store.saved)
	}
}
