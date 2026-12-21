package main

import (
	"errors"
	"fmt"
	"sync"
	"time"
)

// livehandoff_windows.go: quando o companion do USUÁRIO morre com sessão ao
// vivo aberta (logoff, ou reinício feito pelo próprio Windows com alguém
// logado), o serviço passa a mesma sessão (mesmo sessionId/companionToken --
// o relay troca a conexão antiga pela nova) pro companion SYSTEM, que
// enxerga a tela "Saindo"/"Reiniciando"/"Trabalhando em atualizações" da
// desktop Winlogon. Sem isso o dashboard congelava no último frame da área
// de trabalho até a máquina voltar na tela de login (comparado ao vivo com a
// Zamak na AUXILIAR-ASS, 21/12/2026: ela mostra ~25s de "Reiniciando").
//
// Trava de segurança: a troca vai com RequireWinlogon -- o companion SYSTEM
// só aceita com a desktop Winlogon ativa E a sessão do Windows saindo/
// desligando (SM_SHUTTINGDOWN), e encerra a sessão (input bloqueado) assim
// que a desktop deixar de ser a Winlogon (companion.go). Companion do
// usuário que caiu por outro motivo (crash, com a área de trabalho, tela de
// bloqueio ou UAC na tela): a troca é recusada e nada roda como SYSTEM na
// área de trabalho dele.

// liveHandoffTick: cadência da checagem. Curta porque a tela "Reiniciando"
// dura poucas dezenas de segundos.
const liveHandoffTick = 500 * time.Millisecond

// liveHandoffWindow: por quanto tempo depois da morte do companion a troca é
// tentada antes de desistir (ex.: crash com a área de trabalho na tela).
const liveHandoffWindow = 10 * time.Second

// liveHandoffMaxAge: registro mais velho que isso não é trocado. A sessão
// pode ter acabado dentro do companion do usuário (relay fechou, stop
// perdido) sem o serviço saber; sem teto, a próxima morte do companion
// (dias depois, PC de loja fica logado 24/7) tentaria trocar sessão morta.
const liveHandoffMaxAge = 12 * time.Hour

// errLiveHandoffCancelled: o dashboard encerrou a sessão enquanto a troca
// esperava a vez -- não abrir no companion SYSTEM.
var errLiveHandoffCancelled = errors.New("troca cancelada: sessão encerrada pelo dashboard")

type trackedLiveSession struct {
	msg       pipeMessage
	trackedAt time.Time
}

type pendingLiveHandoff struct {
	msg      pipeMessage
	deadline time.Time
	failures int
}

// liveHandoffState guarda as sessões ao vivo abertas no companion do usuário
// e as trocas pendentes depois que ele morreu.
type liveHandoffState struct {
	mu       sync.Mutex
	sessions map[string]trackedLiveSession
	pending  map[string]*pendingLiveHandoff
}

// track registra uma sessão que acabou de abrir no companion do usuário.
func (h *liveHandoffState) track(msg pipeMessage, now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.sessions == nil {
		h.sessions = map[string]trackedLiveSession{}
	}
	h.sessions[msg.SessionID] = trackedLiveSession{msg: msg, trackedAt: now}
}

// untrack tira a sessão do registro e de qualquer troca pendente (o
// dashboard encerrou a sessão).
func (h *liveHandoffState) untrack(sessionID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.sessions, sessionID)
	delete(h.pending, sessionID)
}

// arm move as sessões registradas pra troca pendente quando o companion do
// usuário não está mais vivo. companionAlive é avaliado COM o lock: um track
// de sessão nova (companion recém-relançado) nunca é armado com um "morto"
// lido antes dele. Devolve um snapshot das pendentes.
func (h *liveHandoffState) arm(companionAlive func() bool, now time.Time) []*pendingLiveHandoff {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.sessions) > 0 && !companionAlive() {
		if h.pending == nil {
			h.pending = map[string]*pendingLiveHandoff{}
		}
		for sid, t := range h.sessions {
			if now.Sub(t.trackedAt) > liveHandoffMaxAge {
				logInfo(fmt.Sprintf("liveHandoff: sessão %s registrada há mais de %s, descartada sem troca", sid, liveHandoffMaxAge))
				continue
			}
			logInfo(fmt.Sprintf("liveHandoff: companion do usuário morreu com a sessão %s aberta -- tentando passar pro companion SYSTEM", sid))
			h.pending[sid] = &pendingLiveHandoff{msg: t.msg, deadline: now.Add(liveHandoffWindow)}
		}
		h.sessions = map[string]trackedLiveSession{}
	}
	out := make([]*pendingLiveHandoff, 0, len(h.pending))
	for _, p := range h.pending {
		out = append(out, p)
	}
	return out
}

// stillPending: p ainda é a troca pendente da sessão (nenhum untrack no
// meio). Chamado pelo companion SYSTEM já com o lock dele (s.mu) -- como o
// stop faz untrack ANTES de owns() (que pega s.mu), ou o stop vê a sessão
// no SYSTEM, ou a troca vê o cancelamento; nunca os dois perdem.
func (h *liveHandoffState) stillPending(p *pendingLiveHandoff) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.pending[p.msg.SessionID] == p
}

// settle registra o resultado de uma tentativa de troca.
func (h *liveHandoffState) settle(p *pendingLiveHandoff, err error, now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	sid := p.msg.SessionID
	if h.pending[sid] != p {
		return // untrack no meio da tentativa: o dashboard já encerrou
	}
	switch {
	case errors.Is(err, errLiveHandoffCancelled):
		return
	case err == nil:
		delete(h.pending, sid)
		logInfo(fmt.Sprintf("liveHandoff: sessão %s passou pro companion SYSTEM", sid))
	case !now.Before(p.deadline):
		delete(h.pending, sid)
		logWarn(fmt.Sprintf("liveHandoff: desisti da sessão %s depois de %d tentativa(s): %v", sid, p.failures+1, err))
	default:
		p.failures++
		if p.failures == 1 {
			logInfo(fmt.Sprintf("liveHandoff: troca da sessão %s ainda não aceita (tentando por até %s): %v", sid, liveHandoffWindow, err))
		}
	}
}

// liveHandoffTryFn: tenta abrir a sessão no companion SYSTEM; stillPending
// é checado já com o lock do companion SYSTEM.
type liveHandoffTryFn func(msg pipeMessage, stillPending func() bool) error

// tick faz uma rodada: arma as trocas se o companion morreu e tenta cada
// pendente. try roda SEM h.mu (a troca espera a pipe do SYSTEM por até
// systemCompanionPipeWait).
func (h *liveHandoffState) tick(companionAlive func() bool, now time.Time, try liveHandoffTryFn) {
	for _, p := range h.arm(companionAlive, now) {
		if !h.stillPending(p) {
			continue
		}
		p := p
		h.settle(p, try(p.msg, func() bool { return h.stillPending(p) }), now)
	}
}

// liveHandoffLoop roda enquanto o serviço vive. Desligado junto com
// featureSessionZeroCapture (sem a flag, track nunca registra nada).
func (a *Agent) liveHandoffLoop() {
	ticker := time.NewTicker(liveHandoffTick)
	defer ticker.Stop()
	for {
		select {
		case <-a.stopCh:
			return
		case <-ticker.C:
			a.liveHandoffTickOnce()
		}
	}
}

// liveHandoffTickOnce: recover por tick (Win32 no lançamento do SYSTEM) --
// um panic não pode desligar a troca até o serviço reiniciar.
func (a *Agent) liveHandoffTickOnce() {
	defer func() {
		if r := recover(); r != nil {
			logError(fmt.Sprintf("liveHandoff panic: %v", r))
		}
	}()
	a.liveHandoff.tick(a.hasLiveCompanion, time.Now(), a.systemCompanion.handoffLiveSession)
}
