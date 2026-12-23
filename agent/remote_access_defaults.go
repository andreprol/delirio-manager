package main

import "fmt"

// loadServiceConfig é o loadConfig do SERVIÇO: carrega e, uma única vez por
// máquina, liga o Acesso Remoto completo (ver enableRemoteAccessOnce).
//
// Com erro de leitura não aplica nada: o cfg devolvido por loadConfig nesse
// caso é o padrão com identidade efêmera, e gravá-lo trocaria a identidade
// real da máquina (incidente 15/11/2026).
func loadServiceConfig() (*Config, error) {
	cfg, err := loadConfig()
	if err != nil {
		return cfg, err
	}
	enableRemoteAccessOnce(cfg)
	return cfg, nil
}

// enableRemoteAccessOnce liga featureLiveAccess + featureSessionZeroCapture
// (tela de login, bloqueio e reinício) na primeira vez que esta máquina sobe
// com a 1.10.12 ou mais nova, e grava a marca RemoteAccessDefaultsApplied.
//
// Por que no agent e não por script (rollout-feature-flag.ps1): o script só
// alcança quem está online, reinicia o serviço uma segunda vez e não cobre
// instalação nova. Aqui cada máquina se ajusta no mesmo restart da
// atualização, inclusive as que estavam offline.
//
// A marca existe pra respeitar o operador: depois de aplicada, desligar a
// chave com toggle-feature-flag.ps1/rollout-feature-flag.ps1 (que preservam
// os outros campos do config.json) continua valendo nos próximos starts.
// Exceção: um exe sem o campo da marca (1.10.11 ou anterior) a apaga na
// primeira regravação do config.json -- voltar depois pra 1.10.12+ religa.
//
// Só muda a memória se a gravação deu certo: o companion lê o config.json do
// disco (loadConfigReadOnly), e ligar só aqui deixaria os dois processos
// discordando. Falhou = segue como estava e tenta de novo no próximo start.
func enableRemoteAccessOnce(cfg *Config) {
	if cfg.RemoteAccessDefaultsApplied {
		return
	}
	apply := func(c *Config) {
		c.FeatureLiveAccess = true
		c.FeatureSessionZeroCapture = true
		c.RemoteAccessDefaultsApplied = true
	}
	// Cópia: se a releitura do disco falhar, saveConfigPreservingDiskEdits
	// aplica em cima do fallback recebido, antes de saber se vai gravar.
	fallback := *cfg
	if err := saveConfigPreservingDiskEdits(&fallback, apply); err != nil {
		logWarn(fmt.Sprintf("Acesso Remoto: não deu pra gravar as chaves no config.json (%v) -- tenta de novo no próximo start", err))
		return
	}
	apply(cfg)
	logInfo("Acesso Remoto completo ligado nesta máquina (featureLiveAccess + featureSessionZeroCapture) -- aplicado uma única vez.")
}
