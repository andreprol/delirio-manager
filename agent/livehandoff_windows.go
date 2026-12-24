package main

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// livehandoff_windows.go: roteador das sessões ao vivo entre os dois
// companions. Quem atende uma sessão segue a TELA ATIVA do console:
//
//   - tela do Windows (máquina bloqueada, "Saindo"/"Reiniciando"/
//     "Trabalhando em atualizações", ou companion do usuário morto) ->
//     companion SYSTEM, o único que enxerga a desktop Winlogon;
//   - área de trabalho do usuário (desbloqueada, companion do usuário vivo)
//     -> companion do usuário.
//
// A troca usa a mesma sessão (mesmo sessionId/companionToken): o relay
// aceita a conexão nova no lugar da antiga e fecha a velha com 4003
// (terminal, ela não reconecta). Sem isso o dashboard ficava preto na tela
// de bloqueio e congelava no último frame durante o reinício (comparado ao
// vivo com a Zamak na AUXILIAR-ASS, 21/12/2026).
//
// Trava de segurança: a ida pro SYSTEM com usuário logado vai com
// RequireWinlogon -- o companion SYSTEM só aceita com a desktop Winlogon
// ativa E a sessão bloqueada ou saindo/desligando, barra input fora da
// Winlogon e encerra a sessão se a área de trabalho ficar na tela sem o
// companion do usuário assumir (companion.go). UAC/Ctrl+Alt+Del com a
// máquina desbloqueada ficam de fora.

// liveHandoffTick: cadência da checagem. Curta porque a tela "Reiniciando"
// dura poucas dezenas de segundos.
const liveHandoffTick = 500 * time.Millisecond

// liveHandoffMaxAge: registro mais velho que isso é descartado. A sessão
// pode ter acabado dentro de um companion (relay fechou, stop perdido) sem o
// serviço saber; sem teto, uma troca dias depois (PC de loja fica logado
// 24/7) tentaria mover sessão morta.
const liveHandoffMaxAge = 12 * time.Hour

// liveMoveMaxBackoff: teto da espera entre tentativas de troca que falharam
// (1s, 2s, 4s... até isto).
const liveMoveMaxBackoff = 30 * time.Second

// liveMoveFailureLogEvery: loga a 1ª falha e depois 1 a cada N.
const liveMoveFailureLogEvery = 10

// liveRouteOrphanTimeout: sessão sem companion nenhum por mais que isto é
// descartada -- o relay do servidor já a encerrou (companionLostGraceMs =
// 40s em server/services/liveSessionRelay.js).
const liveRouteOrphanTimeout = 40 * time.Second

// liveReleaseDelay: espera antes de tirar a sessão do companion de origem
// depois de uma troca. Normalmente o relay já fechou a conexão de origem com
// 4003 quando o destino conectou; liberar antes disso faria o relay ver uma
// queda inesperada (aviso "reconectando" no dashboard e timer de 40s).
const liveReleaseDelay = 3 * time.Second

// liveMoveCooldown: depois de uma troca, a mesma sessão não troca de novo
// antes disto. Bloqueia/desbloqueia em ~1s (Windows Hello) com o WS do
// destino ainda discando faria a cópia velha conectar por último no relay
// e a liberação atrasada derrubar a outra -- sessão sem companion. Maior que
// liveReleaseDelay: a origem já foi liberada quando a volta acontece.
const liveMoveCooldown = 4 * time.Second

// liveReconcileEvery: de quanto em quanto tempo o roteador pergunta ao
// companion dono de cada sessão se ela ainda existe lá. A sessão acaba
// sozinha dentro do companion (servidor encerrou: janela fechada sem o stop
// chegar, ou reconexão desistiu) sem o serviço saber; sem isso a rota
// ficava, e a cada bloqueio/reinício o roteador reabria sessão morta -- o
// companion discava e levava 4000 até desistir (AUXILIAR-ASS, 21/12/2026).
const liveReconcileEvery = 10 * time.Second

// liveSessionQueryTimeout: teto da pergunta "live-session-active" na pipe.
const liveSessionQueryTimeout = 3 * time.Second

// errLiveHandoffCancelled: o dashboard encerrou a sessão enquanto a troca
// esperava a vez -- não abrir no destino.
var errLiveHandoffCancelled = errors.New("troca cancelada: sessão encerrada pelo dashboard")

// liveOwner: qual companion está com a sessão.
type liveOwner int

const (
	// ownerNone: nenhum (ex.: o companion do usuário caiu com ela).
	ownerNone liveOwner = iota
	ownerUser
	ownerSystem
)

func (o liveOwner) String() string {
	switch o {
	case ownerUser:
		return "usuário"
	case ownerSystem:
		return "SYSTEM"
	}
	return "nenhum"
}

type liveRoute struct {
	msg       pipeMessage
	trackedAt time.Time
	owner     liveOwner
	// userGen: geração do companion do usuário que tem a sessão (owner ==
	// ownerUser). Companion relançado (geração nova) não tem a sessão.
	userGen  uint64
	nextTry  time.Time
	failures int
	moving   bool // troca em andamento, sem h.mu
	// target: destino da última tentativa -- mudou, zera o backoff.
	target liveOwner
	// noneSince: desde quando nenhum companion tem a sessão.
	noneSince time.Time
	// settledUntil: fim do liveMoveCooldown da última troca.
	settledUntil time.Time
	// elevatedUntil: carência do adminControl. Depois da última leitura de
	// janela elevada em foco, a sessão fica no SYSTEM até aqui -- evita piscar
	// quando o foco passa rápido por uma janela média (menu, alt-tab) entre
	// duas elevadas. Ver routeWantsSystemForElevation.
	elevatedUntil time.Time
	// systemAdmin: quando owner == ownerSystem, qual sabor -- adminControl
	// (janela elevada, input liberado) ou winlogon (tela de login/bloqueio).
	// Usado por planSystemFlavor pra NÃO tentar elevar uma sessão que está no
	// SYSTEM por bloqueio no mesmo dono (o winlogonGuard mataria e o gate
	// winlogon bloquearia) -- ela volta pro usuário primeiro e re-eleva como
	// troca de dono limpa.
	systemAdmin bool
}

// liveHandoffState: rotas das sessões ao vivo abertas pelo serviço.
type liveHandoffState struct {
	mu     sync.Mutex
	routes map[string]*liveRoute
	// lastReconcile: última conferência com os companions (só o tick mexe).
	lastReconcile time.Time
}

// liveEnv: o que o roteador lê e faz a cada tick (injetável nos testes).
type liveEnv struct {
	// userCompanion: geração atual do companion do usuário e se está vivo.
	userCompanion func() (gen uint64, alive bool)
	// consoleLock: sessão do console bloqueada? known=false se não deu pra ler.
	consoleLock func() (locked, known bool)
	// toSystem abre a sessão no companion SYSTEM; still é checado já com o
	// lock do companion SYSTEM.
	toSystem func(msg pipeMessage, still func() bool) error
	// toUser abre a sessão no companion do usuário.
	toUser func(msg pipeMessage) error
	// systemHas: o companion SYSTEM ainda tem a sessão (processo vivo)?
	systemHas func(sessionID string) bool
	// foregroundElevated: a janela em foco na sessão do companion do usuário é
	// elevada (alta integridade)? known=false não troca de dono. Consultado
	// sem h.mu (pipe pro companion do usuário) -- ver plan.
	foregroundElevated func() (elevated, known bool)
	// stopUser encerra a sessão no companion do usuário na hora (stop do
	// dashboard que chegou no meio de uma troca).
	stopUser func(sessionID string)
	// ownerHas pergunta ao companion owner se a sessão ainda roda lá.
	// known=false: não deu pra perguntar (nada se conclui).
	ownerHas func(owner liveOwner, sessionID string) (has, known bool)
	// forgetEnded limpa o companion dono depois do descarte (SYSTEM: tira
	// do registro e encerra o processo vazio).
	forgetEnded func(owner liveOwner, sessionID string)
	// releaseSystem / releaseUser tiram a sessão do companion de origem
	// depois de uma troca (com atraso, ver liveReleaseDelay).
	releaseSystem func(sessionID string)
	releaseUser   func(sessionID string)
}

// track registra uma sessão recém-aberta e quem está com ela.
func (h *liveHandoffState) track(msg pipeMessage, owner liveOwner, userGen uint64, now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.routes == nil {
		h.routes = map[string]*liveRoute{}
	}
	h.routes[msg.SessionID] = &liveRoute{msg: msg, trackedAt: now, owner: owner, userGen: userGen}
}

// untrack tira a sessão do roteador (o dashboard encerrou). Troca em
// andamento é cancelada (toSystem) ou desfeita (toUser) -- ver finish.
func (h *liveHandoffState) untrack(sessionID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.routes, sessionID)
}

func (h *liveHandoffState) isCurrent(r *liveRoute) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.routes[r.msg.SessionID] == r
}

// desiredOwner: quem deve atender agora. Estado de bloqueio desconhecido
// (erro ao ler) não move nada que já está atendido.
func desiredOwner(userAlive, locked, lockKnown, elevated bool, current liveOwner) liveOwner {
	switch {
	case !userAlive:
		return ownerSystem
	case !lockKnown && current != ownerNone:
		return current
	case lockKnown && locked:
		return ownerSystem
	case elevated:
		// Desbloqueada e logada, mas janela ELEVADA em foco: só o companion
		// SYSTEM injeta nela (acima do UIPI). adminControl.
		return ownerSystem
	default:
		return ownerUser
	}
}

// adminControlGrace: depois da última leitura de janela elevada em foco, a
// sessão fica no companion SYSTEM por este tempo -- evita piscar quando o foco
// passa rápido por uma janela média (menu, alt-tab) entre duas elevadas.
const adminControlGrace = 8 * time.Second

// routeWantsSystemForElevation: a rota quer o companion SYSTEM por janela
// elevada em foco? Só no modo Normal. Atualiza a carência (elevatedUntil) com
// h.mu (planRoute). Leitura incerta (fgKnown=false) não liga nem desliga,
// só deixa a carência vigente decair.
func routeWantsSystemForElevation(r *liveRoute, st liveState) bool {
	if r.msg.Mode != liveSessionNormalMode || !st.fgKnown {
		return !r.elevatedUntil.IsZero() && st.now.Before(r.elevatedUntil)
	}
	if st.fgElevated {
		r.elevatedUntil = st.now.Add(adminControlGrace)
		return true
	}
	return st.now.Before(r.elevatedUntil)
}

type liveMove struct {
	route   *liveRoute
	from    liveOwner
	to      liveOwner
	userGen uint64
	// adminControl: a troca pro SYSTEM é por janela elevada (não tela de
	// login/bloqueio) -- vira msg.AdminControl (ver run).
	adminControl bool
}

// plan decide as trocas deste tick, com h.mu (o estado dos companions é
// lido com o lock: um track novo nunca é avaliado com leitura velha). O
// companion SYSTEM é consultado ANTES (sem h.mu): handoffLiveSession pega
// s.mu e depois h.mu (stillPending), então aqui nunca h.mu -> s.mu.
func (h *liveHandoffState) plan(env liveEnv, now time.Time) []liveMove {
	systemHas := map[string]bool{}
	for _, sid := range h.systemOwned() {
		systemHas[sid] = env.systemHas(sid)
	}
	// foregroundElevated é pipe pro companion do usuário -- consultado SEM
	// h.mu (como systemHas) e só com sessão aberta (senão seria uma ida à
	// pipe a cada tick com a frota ociosa).
	var fgElevated, fgKnown bool
	if h.hasRoutes() {
		fgElevated, fgKnown = env.foregroundElevated()
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.routes) == 0 {
		return nil
	}
	st := liveState{now: now, systemHas: systemHas, fgElevated: fgElevated, fgKnown: fgKnown}
	st.gen, st.alive = env.userCompanion()
	st.locked, st.lockKnown = env.consoleLock()
	var moves []liveMove
	for sid, r := range h.routes {
		m, drop := planRoute(r, st)
		if drop {
			delete(h.routes, sid)
		} else if m != nil {
			moves = append(moves, *m)
		}
	}
	return moves
}

// liveState: o que plan leu neste tick.
type liveState struct {
	now               time.Time
	gen               uint64
	alive             bool
	locked, lockKnown bool
	systemHas         map[string]bool
	// fgElevated/fgKnown: janela elevada em foco na sessão do companion do
	// usuário (adminControl). fgKnown=false = leitura falhou, não troca dono.
	fgElevated, fgKnown bool
}

// lostByOwner: o companion dono da rota não tem mais a sessão -- o SYSTEM
// morreu/perdeu, ou o do usuário morreu/foi relançado (geração nova).
func lostByOwner(r *liveRoute, st liveState) bool {
	switch r.owner {
	case ownerSystem:
		has, checked := st.systemHas[r.msg.SessionID]
		return checked && !has
	case ownerUser:
		return !st.alive || r.userGen != st.gen
	}
	return false
}

// planRoute: atualiza o dono real da rota e decide se ela troca agora
// (move != nil) ou sai do registro (drop). Chamado com h.mu.
func planRoute(r *liveRoute, st liveState) (move *liveMove, drop bool) {
	if r.moving {
		return nil, false
	}
	if lostByOwner(r, st) {
		r.owner = ownerNone
	}
	if dropLiveRoute(r, st.now) {
		return nil, true
	}
	want, adminControl := planSystemFlavor(r, st)
	if want == r.owner {
		return nil, false
	}
	if want != r.target {
		r.target, r.failures, r.nextTry = want, 0, time.Time{}
	}
	// Cooldown só entre duas cópias vivas: sem dono, a cópia velha morreu e
	// não há com quem disputar o relay -- reabre na hora.
	if st.now.Before(r.nextTry) || (r.owner != ownerNone && st.now.Before(r.settledUntil)) {
		return nil, false
	}
	r.moving = true
	return buildLiveMove(r, st, want, adminControl), false
}

// planSystemFlavor: dono desejado da rota e, indo pro SYSTEM, se é adminControl
// (janela elevada, input liberado) ou winlogon. Extraído de planRoute pro
// limite de complexidade ciclomática (cyclop, max 10).
//
// Numa sessão que JÁ está no SYSTEM por BLOQUEIO (winlogon, owner==System e
// !systemAdmin), a elevação é ignorada de propósito: deixa a sessão voltar pro
// companion do usuário no desbloqueio e, se a janela elevada persistir, o tick
// seguinte re-handoffa User->System-admin (troca de DONO limpa). Sem isso,
// winlogon->admin seria uma troca de sabor no MESMO dono, que planRoute não
// emite (want==owner), deixando a sessão presa no gate winlogon (bloqueia
// input desbloqueado) e no winlogonGuard (encerraria a sessão em ~20s).
func planSystemFlavor(r *liveRoute, st liveState) (liveOwner, bool) {
	elevated := routeWantsSystemForElevation(r, st)
	if r.owner == ownerSystem && !r.systemAdmin {
		elevated = false
	}
	want := desiredOwner(st.alive, st.locked, st.lockKnown, elevated, r.owner)
	// adminControl só quando a razão de ir pro SYSTEM é elevação (desbloqueada
	// + logada); travada/sem-usuário é tela de login/bloqueio (winlogon).
	adminControl := want == ownerSystem && elevated && st.alive && !(st.lockKnown && st.locked)
	return want, adminControl
}

// buildLiveMove monta a troca -- recebe o adminControl já decidido por
// planSystemFlavor (não re-deriva a razão).
func buildLiveMove(r *liveRoute, st liveState, want liveOwner, adminControl bool) *liveMove {
	return &liveMove{route: r, from: r.owner, to: want, userGen: st.gen, adminControl: adminControl}
}

// hasRoutes: há alguma sessão ao vivo registrada? Checagem rápida pra decidir
// se vale a ida à pipe de foregroundElevated (sem sessão aberta, não vale).
// Corrida com um track logo depois é inofensiva: o próximo tick (500ms) pega.
func (h *liveHandoffState) hasRoutes() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.routes) > 0
}

// systemOwned: sessões que o roteador acha que estão no companion SYSTEM.
func (h *liveHandoffState) systemOwned() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []string
	for sid, r := range h.routes {
		if r.owner == ownerSystem && !r.moving {
			out = append(out, sid)
		}
	}
	return out
}

// dropLiveRoute: registro velho demais, ou sessão sem companion há mais do
// que o relay espera (ele já a encerrou). Atualiza noneSince.
func dropLiveRoute(r *liveRoute, now time.Time) bool {
	if r.owner != ownerNone {
		r.noneSince = time.Time{}
	} else if r.noneSince.IsZero() {
		r.noneSince = now
	}
	switch {
	case now.Sub(r.trackedAt) > liveHandoffMaxAge:
		logInfo(fmt.Sprintf("liveHandoff: sessão %s registrada há mais de %s, descartada", r.msg.SessionID, liveHandoffMaxAge))
		return true
	case r.owner == ownerNone && now.Sub(r.noneSince) > liveRouteOrphanTimeout:
		logInfo(fmt.Sprintf("liveHandoff: sessão %s sem companion há mais de %s (o servidor já a encerrou), descartada", r.msg.SessionID, liveRouteOrphanTimeout))
		return true
	}
	return false
}

// ownerIfSettled: dono atual da sessão, se não houver troca em andamento.
func (h *liveHandoffState) ownerIfSettled(sessionID string) (liveOwner, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.routes[sessionID]
	if !ok || r.moving {
		return ownerNone, false
	}
	return r.owner, true
}

// run executa uma troca SEM h.mu (espera pipe de companion por segundos).
func (h *liveHandoffState) run(m liveMove, env liveEnv, now time.Time) {
	var err error
	if m.to == ownerSystem {
		msg := m.route.msg
		msg.AdminControl = m.adminControl
		err = env.toSystem(msg, func() bool { return h.isCurrent(m.route) })
	} else {
		err = env.toUser(m.route.msg)
	}
	if isLiveSessionAlreadyActive(err) {
		err = nil // o destino já tem a sessão (ex.: timeout depois de aceitar)
	}
	h.finish(m, err, env, now)
}

// finish registra o resultado e tira a sessão do companion de origem.
func (h *liveHandoffState) finish(m liveMove, err error, env liveEnv, now time.Time) {
	sid := m.route.msg.SessionID
	current, failures := h.record(m, err, now)
	switch {
	case err == nil && !current:
		// Stop chegou durante a troca: a sessão não pode ficar viva no destino.
		if m.to == ownerUser {
			env.stopUser(sid)
		}
	case err == nil:
		logInfo(fmt.Sprintf("liveHandoff: sessão %s passou do companion %s pro companion %s (adminControl %v)", sid, m.from, m.to, m.adminControl))
		releaseLiveOrigin(m, env)
	case errors.Is(err, errLiveHandoffCancelled):
	case failures == 1 || failures%liveMoveFailureLogEvery == 0:
		logInfo(fmt.Sprintf("liveHandoff: sessão %s não passou pro companion %s (%dª tentativa, tento de novo): %v", sid, m.to, failures, err))
	}
}

// record grava o resultado da troca na rota (com h.mu). current=false se o
// dashboard encerrou a sessão no meio.
func (h *liveHandoffState) record(m liveMove, err error, now time.Time) (current bool, failures int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := m.route
	r.moving = false
	current = h.routes[r.msg.SessionID] == r
	switch {
	case !current || errors.Is(err, errLiveHandoffCancelled):
	case err == nil:
		r.owner, r.failures, r.nextTry = m.to, 0, time.Time{}
		r.settledUntil = now.Add(liveMoveCooldown)
		r.systemAdmin = m.to == ownerSystem && m.adminControl
		if m.to == ownerUser {
			r.userGen = m.userGen
		}
	default:
		r.failures++
		r.nextTry = now.Add(liveMoveBackoff(r.failures))
	}
	return current, r.failures
}

// isLiveSessionAlreadyActive: o companion respondeu que já tem a sessão.
func isLiveSessionAlreadyActive(err error) bool {
	return err != nil && strings.Contains(err.Error(), liveSessionAlreadyActiveMsg)
}

// releaseLiveOrigin tira a sessão do companion que a tinha antes da troca
// (normalmente o relay já fechou a conexão velha com 4003; isto garante).
func releaseLiveOrigin(m liveMove, env liveEnv) {
	sid := m.route.msg.SessionID
	switch m.from {
	case ownerSystem:
		env.releaseSystem(sid)
	case ownerUser:
		env.releaseUser(sid)
	}
}

func liveMoveBackoff(failures int) time.Duration {
	if failures > 6 {
		return liveMoveMaxBackoff
	}
	d := time.Second << (failures - 1)
	if d > liveMoveMaxBackoff {
		return liveMoveMaxBackoff
	}
	return d
}

// tick faz uma rodada: confere sessões que acabaram sozinhas (a cada
// liveReconcileEvery), decide as trocas e executa uma a uma.
func (h *liveHandoffState) tick(env liveEnv, now time.Time) {
	if now.Sub(h.lastReconcile) >= liveReconcileEvery {
		h.lastReconcile = now
		h.reconcile(env)
	}
	for _, m := range h.plan(env, now) {
		h.run(m, env, now)
	}
}

// liveCheck: retrato de uma rota assentada, pra conferir sem h.mu.
type liveCheck struct {
	route   *liveRoute
	owner   liveOwner
	userGen uint64
	settled time.Time
}

// reconcile tira do roteador as sessões que o companion dono diz terem sido
// encerradas pelo servidor. Pergunta sem h.mu (pipe); só descarta se a rota
// não mudou nesse meio tempo (mesmo dono, sem troca, mesma geração do
// companion do usuário). Companion do usuário morto ou relançado não é
// consultado: a pipe esperaria o timeout segurando a troca (plan já trata).
func (h *liveHandoffState) reconcile(env liveEnv) {
	for _, c := range h.settledRoutes() {
		if c.owner == ownerUser {
			if gen, alive := env.userCompanion(); !alive || gen != c.userGen {
				continue
			}
		}
		sid := c.route.msg.SessionID
		has, known := env.ownerHas(c.owner, sid)
		if !known || has {
			continue
		}
		gen, alive := env.userCompanion()
		if h.dropEnded(c, gen, alive) {
			env.forgetEnded(c.owner, sid)
		}
	}
}

// settledRoutes: rotas com dono e sem troca em andamento.
func (h *liveHandoffState) settledRoutes() []liveCheck {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []liveCheck
	for _, r := range h.routes {
		if r.moving || r.owner == ownerNone {
			continue
		}
		out = append(out, liveCheck{route: r, owner: r.owner, userGen: r.userGen, settled: r.settledUntil})
	}
	return out
}

// dropEnded descarta a rota se ela continua como estava quando o companion
// respondeu. Companion do usuário relançado no meio (geração nova): a
// resposta "não" veio do processo novo -- não descarta, o plan reabre.
func (h *liveHandoffState) dropEnded(c liveCheck, gen uint64, alive bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := c.route
	sid := r.msg.SessionID
	if h.routes[sid] != r || r.moving || r.owner != c.owner || !r.settledUntil.Equal(c.settled) {
		return false
	}
	if c.owner == ownerUser && (!alive || gen != c.userGen || r.userGen != c.userGen) {
		return false
	}
	delete(h.routes, sid)
	logInfo(fmt.Sprintf("liveHandoff: sessão %s encerrada pelo servidor (companion %s), descartada", sid, c.owner))
	return true
}

// liveHandoffLoop roda enquanto o serviço vive. Desligado junto com
// featureSessionZeroCapture (sem a flag, track nunca registra nada).
func (a *Agent) liveHandoffLoop() {
	ticker := time.NewTicker(liveHandoffTick)
	defer ticker.Stop()
	env := a.liveEnv()
	for {
		select {
		case <-a.stopCh:
			return
		case <-ticker.C:
			a.liveHandoffTickOnce(env)
		}
	}
}

// liveHandoffTickOnce: recover por tick (Win32 no lançamento do SYSTEM) --
// um panic não pode desligar a troca até o serviço reiniciar.
func (a *Agent) liveHandoffTickOnce(env liveEnv) {
	defer func() {
		if r := recover(); r != nil {
			logError(fmt.Sprintf("liveHandoff panic: %v", r))
		}
	}()
	a.liveHandoff.tick(env, time.Now())
}

func (a *Agent) liveEnv() liveEnv {
	return liveEnv{
		userCompanion: func() (uint64, bool) { return a.companionGen.Load(), a.hasLiveCompanion() },
		consoleLock:   a.screenLockState,
		toSystem:      a.systemCompanion.handoffLiveSession,
		toUser:        startOnUserCompanion,
		systemHas:     a.systemCompanion.hasLiveSession,
		foregroundElevated: func() (bool, bool) {
			// Só o companion do usuário (na sessão interativa) sabe responder;
			// sem ele vivo, não há janela do usuário a inspecionar.
			if !a.hasLiveCompanion() {
				return false, false
			}
			return userForegroundWindowElevated()
		},
		ownerHas: func(owner liveOwner, sid string) (bool, bool) {
			if owner == ownerSystem {
				return a.systemCompanion.liveSessionActive(sid)
			}
			return userCompanionHasLiveSession(sid)
		},
		forgetEnded: func(owner liveOwner, sid string) {
			if owner == ownerSystem {
				a.systemCompanion.forgetEnded(sid)
			}
		},
		stopUser: stopOnUserCompanion,
		releaseSystem: func(sid string) {
			a.releaseLiveOriginLater(sid, ownerUser, func() { a.systemCompanion.stopLiveSession(sid) })
		},
		releaseUser: func(sid string) {
			a.releaseLiveOriginLater(sid, ownerSystem, func() { stopOnUserCompanion(sid) })
		},
	}
}

// releaseLiveOriginLater libera a origem depois de liveReleaseDelay, só se a
// sessão continuar (sem troca em andamento) no destino da troca -- se ela
// já voltou pra origem nesse meio tempo, liberar mataria a sessão nova.
func (a *Agent) releaseLiveOriginLater(sessionID string, destination liveOwner, release func()) {
	safeGo("liveRelease-"+sessionID, func() {
		time.Sleep(liveReleaseDelay)
		if owner, settled := a.liveHandoff.ownerIfSettled(sessionID); settled && owner == destination {
			release()
		}
	})
}

// consoleLockState: a sessão do console está bloqueada?
func consoleLockState() (locked, known bool) {
	console, err := consoleSessionIDFn()
	if err != nil {
		return false, false
	}
	return sessionLockStateFn(console)
}

// screenLockState: a tela que o operador deve ver está bloqueada? Quem
// trabalha por Área de Trabalho Remota está noutra sessão, e o console fica
// parado na tela de login: olhar só o console mandava o Acesso Remoto pra
// essa tela vazia, com o usuário trabalhando (DANIELA-ESC, 23/12/2026).
func (a *Agent) screenLockState() (locked, known bool) {
	if sid, ok := a.remoteUserSession(); ok {
		return sessionLockStateFn(sid)
	}
	return consoleLockState()
}

// remoteUserSession: sessão do companion do usuário quando ela está em uso
// (Active) fora do console. RDP desconectado não conta: ninguém está vendo.
func (a *Agent) remoteUserSession() (uint32, bool) {
	if !a.hasLiveCompanion() {
		return 0, false
	}
	userSession := a.companionSession.Load()
	console, err := consoleSessionIDFn()
	if err != nil || userSession == console {
		return 0, false
	}
	sessions, err := enumerateSessionsFn()
	if err != nil {
		return 0, false
	}
	for _, s := range sessions {
		if s.ID == userSession {
			return userSession, s.State == wtsStateActive
		}
	}
	return 0, false
}

// screenLocked: bloqueio confirmado (erro de leitura conta como não).
func (a *Agent) screenLocked() bool {
	locked, known := a.screenLockState()
	return known && locked
}

// startOnUserCompanion abre a sessão no companion do usuário (pipe).
func startOnUserCompanion(msg pipeMessage) error {
	msg.RequestID = generateUUID()
	msg.RequireWinlogon = false
	_, err := sendPipeRequestFn(msg, pipeHandlerDeadline)
	return err
}

// userCompanionHasLiveSession pergunta ao companion do usuário se a sessão
// ainda roda lá. known=false: pipe falhou ou companion sem a pergunta.
func userCompanionHasLiveSession(sessionID string) (has, known bool) {
	resp, err := sendPipeRequestFn(pipeMessage{
		Type: "live-session-active", RequestID: generateUUID(), SessionID: sessionID,
	}, liveSessionQueryTimeout)
	if err != nil || resp.Active == nil {
		return false, false
	}
	return *resp.Active, true
}

// userForegroundWindowElevated: o companion do usuário dá o PID da janela em
// foco (média integridade não lê o token de processo elevado); o SERVIÇO
// (SYSTEM) lê a integridade desse PID. known=false: pipe falhou, sem PID, ou a
// leitura de integridade falhou -- o roteador não troca de dono.
func userForegroundWindowElevated() (elevated, known bool) {
	resp, err := sendPipeRequestFn(pipeMessage{
		Type: "foreground-elevated", RequestID: generateUUID(),
	}, liveSessionQueryTimeout)
	if err != nil {
		return false, false
	}
	return pidIntegrityElevatedFn(resp.ForegroundPID)
}

// stopOnUserCompanion encerra a sessão no companion do usuário, se houver
// (sem sessão lá é no-op do lado dele).
func stopOnUserCompanion(sessionID string) {
	if _, err := sendPipeRequestFn(pipeMessage{
		Type: "stop-live-session", RequestID: generateUUID(), SessionID: sessionID,
	}, pipeHandlerDeadline); err != nil {
		logWarn(fmt.Sprintf("liveHandoff: stop da sessão %s no companion do usuário falhou: %v", sessionID, err))
	}
}
