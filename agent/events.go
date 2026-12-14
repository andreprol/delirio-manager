package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"math/rand/v2"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf16"
)

// WinEvent represents a single Windows Event Log entry.
type WinEvent struct {
	EventTime   string `json:"eventTime"`
	EventID     int    `json:"eventId"`
	Source      string `json:"source"`
	Level       string `json:"level"`
	Translation string `json:"translation"`
	RawMessage  string `json:"rawMessage"`
}

// EventsPayload is the JSON body sent to POST /api/win-events.
type EventsPayload struct {
	MachineID string     `json:"machineId"`
	Token     string     `json:"token"`
	Events    []WinEvent `json:"events"`
}

// eventTranslations maps Windows Event ID to PT-BR description.
// Cada ID só é consultado de UM provider (ver eventQueries), então a
// tradução por ID não confunde eventos homônimos de outros apps.
var eventTranslations = map[int]string{
	// Kernel-General (IDs modernos de boot no Windows 11)
	12: "Sistema operacional iniciado (boot normal)",
	13: "Sistema operacional desligado normalmente",
	// Kernel-Power
	41:   "Reinicialização inesperada — possível queda de energia ou travamento",
	6008: "Desligamento inesperado anterior detectado pelo sistema",
	1074: "Desligamento ou reinício programado registrado",
	1076: "Motivo do último desligamento registrado pelo operador",
	// EventLog legacy (Windows Server / Windows antigo)
	6005: "Sistema iniciado normalmente",
	6006: "Desligamento limpo do sistema",
	6009: "Versão do Windows registrada na inicialização",
	6013: "Tempo de atividade do sistema registrado",
	// Windows Update
	19: "Windows Update: atualização instalada com sucesso",
	20: "Windows Update: falha na instalação de atualização",
	43: "Windows Update: instalação de atualizações iniciada",
	44: "Windows Update: download de atualizações iniciado",
	// Serviços
	7034: "Serviço do sistema encerrou inesperadamente",
	7036: "Status de serviço do sistema alterado",
	7040: "Tipo de inicialização de serviço alterado",
	7045: "Novo serviço instalado no sistema",
	// Disco
	7:   "Erro de leitura ou escrita detectado no disco",
	51:  "Aviso de erro em dispositivo de armazenamento",
	129: "Timeout de reset no controlador de armazenamento",
	// Rede
	10000: "Adaptador de rede conectado",
	10001: "Adaptador de rede desconectado",
	// Energia / suspensão
	42:  "Sistema entrando em modo de suspensão",
	107: "Sistema saindo de modo de suspensão",
	109: "Kernel iniciou sequência de energia",
	// Segurança
	4624: "Login bem-sucedido no sistema",
	4625: "Tentativa de login falhou",
	4800: "Estação de trabalho bloqueada",
	4801: "Estação de trabalho desbloqueada",
	// BSOD
	1001: "Falha crítica do sistema (BSOD) detectada",
}

// eventQuery é UMA consulta ao wevtutil: um canal, um provider e poucos IDs.
//
// 🔴 Por que várias consultas pequenas em vez de uma só (bug de 05/06 a
// 14/12/2026): o Windows recusa XPath de Event Log com mais de ~23 termos
// "EventID=X or ..." ("A consulta especificada é inválida", exit 15001 —
// medido ao vivo: 23 passa, 24 falha). A versão antiga juntava 31 IDs numa
// consulta só, o wevtutil falhava SEMPRE, e o erro com stdout vazio virava
// "0 eventos" em silêncio — a frota inteira ficou sem nenhum win_event.
// maxXPathTerms abaixo + TestEventQueries_* travam isso.
//
// Provider filtrado de propósito: sem ele, qualquer app que use o mesmo ID
// (ex: ID 1001 do Windows Error Reporting em todo crash de app, ID 41 de
// um driver qualquer) seria traduzido como "BSOD"/"queda de energia".
type eventQuery struct {
	Channel  string
	Provider string // "" = qualquer provider (só onde o ID é inequívoco no canal)
	// ExcludeProvider, com Provider vazio, tira um provider que reusa o ID.
	ExcludeProvider string
	IDs      []int
	// EventDataFilter é um predicado XPath extra sobre EventData (ex: só
	// LogonType interativo no 4624). Vazio = sem filtro.
	EventDataFilter string
	// Max é o /c: do wevtutil — com /rd:true, os Max MAIS RECENTES.
	Max int
	// Fields, se não vazio, é a whitelist de campos do EventData que vão
	// pro rawMessage (LGPD: evento de logon tem SID, GUID, processo etc.
	// que não precisamos guardar). Vazio = todos os campos.
	Fields []string
}

// maxXPathTerms fica bem abaixo do limite real medido (23) — margem pra
// quem for acrescentar ID numa consulta existente sem medir de novo.
const maxXPathTerms = 15

var securityFields = []string{
	"TargetUserName", "TargetDomainName", "LogonType", "IpAddress",
	"WorkstationName", "Status", "SubStatus", "FailureReason",
}

var failedLogonFields = []string{
	"TargetDomainName", "LogonType", "IpAddress",
	"WorkstationName", "Status", "SubStatus", "FailureReason",
}

// eventQueries: soma dos Max = teto de eventos por ciclo (~540), bem
// abaixo do limite de 5mb do express.json no servidor.
var eventQueries = []eventQuery{
	{Channel: "System", Provider: "Microsoft-Windows-Kernel-General", IDs: []int{12, 13}, Max: 50},
	{Channel: "System", Provider: "Microsoft-Windows-Kernel-Power", IDs: []int{41, 42, 107, 109}, Max: 50},
	{Channel: "System", Provider: "EventLog", IDs: []int{6005, 6006, 6008, 6009, 6013}, Max: 50},
	{Channel: "System", Provider: "User32", IDs: []int{1074, 1076}, Max: 50},
	{Channel: "System", Provider: "Microsoft-Windows-WindowsUpdateClient", IDs: []int{19, 20, 43, 44}, Max: 50},
	{Channel: "System", Provider: "Service Control Manager", IDs: []int{7034, 7040, 7045}, Max: 50},
	// 7036 sozinho e com teto menor: é de longe o evento mais frequente
	// (todo start/stop de serviço) e não pode empurrar os críticos acima
	// pra fora do /c: — cada consulta tem o seu próprio teto.
	{Channel: "System", Provider: "Service Control Manager", IDs: []int{7036}, Max: 30},
	{Channel: "System", Provider: "disk", IDs: []int{7, 51}, Max: 30},
	// 129 vem do miniport de storage (storahci, stornvme, iaStorA...) —
	// o nome do provider varia por driver, então filtra por exclusão: o
	// Time-Service também usa 129 no System (NtpClient), comum em domínio.
	{Channel: "System", ExcludeProvider: "Microsoft-Windows-Time-Service", IDs: []int{129}, Max: 30},
	// BSOD de verdade = 1001 do SystemErrorReporting (EventSourceName
	// "BugCheck") no canal System. O 1001 do canal Application é o WER de
	// qualquer crash de app — por isso o canal Application não é mais lido.
	{Channel: "System", Provider: "Microsoft-Windows-WER-SystemErrorReporting", IDs: []int{1001}, Max: 20},
	// 4624 só logon interativo (2), RDP (10) e cache (11) — o resto (logon
	// de serviço/rede, tipo 3/5) dispara dezenas de vezes por minuto.
	{Channel: "Security", Provider: "Microsoft-Windows-Security-Auditing", IDs: []int{4624},
		EventDataFilter: "Data[@Name='LogonType']='2' or Data[@Name='LogonType']='10' or Data[@Name='LogonType']='11'",
		Max:             50, Fields: securityFields},
	// 4625 SEM TargetUserName: usuário costuma digitar a SENHA no campo de
	// usuário por engano, e o 4625 grava isso em texto puro (LGPD).
	{Channel: "Security", Provider: "Microsoft-Windows-Security-Auditing", IDs: []int{4625}, Max: 30, Fields: failedLogonFields},
	// 4800/4801 só existem se a política "Other Logon/Logoff Events"
	// estiver ligada — vazio nas máquinas sem ela, não é erro.
	{Channel: "Security", Provider: "Microsoft-Windows-Security-Auditing", IDs: []int{4800, 4801}, Max: 30, Fields: securityFields},
	{Channel: "Microsoft-Windows-NetworkProfile/Operational", Provider: "Microsoft-Windows-NetworkProfile", IDs: []int{10000, 10001}, Max: 30},
}

// xpathTerms conta os termos booleanos da consulta (IDs + provider +
// filtro de EventData) — é isso que esbarra no limite do Windows.
func (q eventQuery) xpathTerms() int {
	n := len(q.IDs)
	if q.Provider != "" {
		n++
	}
	if q.ExcludeProvider != "" {
		n++
	}
	if q.EventDataFilter != "" {
		n += strings.Count(q.EventDataFilter, " or ") + 1
	}
	return n
}

func (q eventQuery) xpath() string {
	idParts := make([]string, len(q.IDs))
	for i, id := range q.IDs {
		idParts[i] = fmt.Sprintf("EventID=%d", id)
	}
	sys := "(" + strings.Join(idParts, " or ") + ")"
	if q.Provider != "" {
		sys = fmt.Sprintf("Provider[@Name='%s'] and %s", q.Provider, sys)
	} else if q.ExcludeProvider != "" {
		sys = fmt.Sprintf("Provider[@Name!='%s'] and %s", q.ExcludeProvider, sys)
	}
	x := "*[System[" + sys + "]"
	if q.EventDataFilter != "" {
		x += " and EventData[" + q.EventDataFilter + "]"
	}
	return x + "]"
}

func (q eventQuery) label() string {
	p := q.Provider
	if p == "" {
		p = "*"
	}
	return fmt.Sprintf("%s/%s/%v", q.Channel, p, q.IDs)
}

func translateEvent(id int, source string) string {
	if t, ok := eventTranslations[id]; ok {
		return t
	}
	return fmt.Sprintf("Evento do sistema — ID %d, Fonte: %s", id, source)
}

func wevtLevelToString(level int) string {
	switch level {
	case 1:
		return "critical"
	case 2:
		return "error"
	case 3:
		return "warning"
	default:
		return "info"
	}
}

// wevtEvent é o struct para deserializar um <Event> do output XML do wevtutil.
type wevtEvent struct {
	System struct {
		Provider struct {
			Name string `xml:"Name,attr"`
		} `xml:"Provider"`
		EventID     int `xml:"EventID"`
		Level       int `xml:"Level"`
		TimeCreated struct {
			SystemTime string `xml:"SystemTime,attr"`
		} `xml:"TimeCreated"`
	} `xml:"System"`
	EventData struct {
		Data []struct {
			Name  string `xml:"Name,attr"`
			Value string `xml:",chardata"`
		} `xml:"Data"`
	} `xml:"EventData"`
}

// runWevtutilFn é var pra teste substituir o processo externo.
var runWevtutilFn = runWevtutil

// wevtutilTimeout: serviço EventLog travado (log grande/corrompido) não
// pode prender o loop de eventos pra sempre.
const wevtutilTimeout = 30 * time.Second

func wevtutilPath() string {
	if root := os.Getenv("SystemRoot"); root != "" {
		return filepath.Join(root, "System32", "wevtutil.exe")
	}
	return "wevtutil.exe"
}

func runWevtutil(q eventQuery) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), wevtutilTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, wevtutilPath(), "qe", q.Channel,
		"/q:"+q.xpath(),
		"/f:xml",
		"/rd:true", // mais recentes primeiro — sem isso o /c: pega os MAIS ANTIGOS do log
		// UTF-16LE em vez da code page do console: em Windows pt-BR o texto
		// acentuado (nome de serviço, de usuário) saía em cp850/1252 e o
		// xml.Unmarshal recusava a consulta INTEIRA com "invalid UTF-8".
		"/uni:true",
		fmt.Sprintf("/c:%d", q.Max))

	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("wevtutil %s: %w (stderr: %s)", q.label(), err, strings.TrimSpace(errBuf.String()))
	}
	return decodeUTF16LE(out.Bytes()), nil
}

// decodeUTF16LE converte a saída /uni:true do wevtutil (UTF-16LE, com BOM
// FF FE) em UTF-8. Byte ímpar sobrando no fim é descartado.
func decodeUTF16LE(b []byte) []byte {
	u := make([]uint16, len(b)/2)
	for i := range u {
		u[i] = binary.LittleEndian.Uint16(b[2*i:])
	}
	if len(u) > 0 && u[0] == 0xFEFF {
		u = u[1:]
	}
	return []byte(string(utf16.Decode(u)))
}

// collectWindowsEvents roda todas as eventQueries e devolve os eventos com
// since < TimeCreated <= until, em ordem cronológica. O teto until existe
// porque as 13 consultas rodam uma depois da outra: sem ele, um evento
// novo de uma consulta tardia empurraria o cursor por cima de um evento
// gravado depois numa consulta que já tinha rodado (perdido). Evento
// depois de until fica pro próximo ciclo.
//
// Falha de UMA consulta (canal inexistente numa edição do Windows, acesso
// negado ao Security...) só gera log e não derruba as outras. Só devolve
// erro se TODAS falharem — aí o chamador não avança o cursor.
func collectWindowsEvents(since, until time.Time) ([]WinEvent, error) {
	var all []WinEvent
	failures := 0
	var lastErr error
	for _, q := range eventQueries {
		out, err := runWevtutilFn(q)
		if err != nil {
			failures++
			lastErr = err
			logWarn(err.Error())
			continue
		}
		events, total, sawOld, err := parseWevtutilXML(out, since, until, q.Fields)
		if err != nil {
			failures++
			lastErr = fmt.Errorf("%s: %w", q.label(), err)
			logWarn(lastErr.Error())
			continue
		}
		// Bateu o teto sem chegar em nenhum evento anterior à janela: pode
		// ter mais evento dentro dela que ficou de fora (perdido — o cursor
		// avança). Visível no log pra calibrar o Max, em vez de silencioso.
		if total >= q.Max && !sawOld {
			logWarn(fmt.Sprintf("wevtutil %s: teto de %d atingido — eventos mais antigos da janela descartados", q.label(), q.Max))
		}
		all = append(all, events...)
	}

	if failures == len(eventQueries) {
		return nil, fmt.Errorf("todas as %d consultas ao Event Log falharam, última: %w", failures, lastErr)
	}

	sort.SliceStable(all, func(i, j int) bool {
		return all[i].EventTime < all[j].EventTime
	})
	return all, nil
}

// toWinEvent monta o WinEvent; allowed vazio = todos os campos do EventData
// no rawMessage, senão só os da whitelist.
func toWinEvent(e wevtEvent, allowed map[string]bool) WinEvent {
	rawParts := make([]string, 0, len(e.EventData.Data))
	for _, d := range e.EventData.Data {
		if d.Value == "" || (len(allowed) > 0 && !allowed[d.Name]) {
			continue
		}
		if d.Name != "" {
			rawParts = append(rawParts, d.Name+": "+d.Value)
		} else {
			rawParts = append(rawParts, d.Value)
		}
	}
	return WinEvent{
		EventTime:   e.System.TimeCreated.SystemTime,
		EventID:     e.System.EventID,
		Source:      e.System.Provider.Name,
		Level:       wevtLevelToString(e.System.Level),
		Translation: translateEvent(e.System.EventID, e.System.Provider.Name),
		RawMessage:  strings.Join(rawParts, " | "),
	}
}

// parseEventTime aceita o SystemTime do wevtutil (7 casas de fração, Z).
func parseEventTime(s string) (time.Time, error) {
	return time.Parse(time.RFC3339Nano, s)
}

// parseWevtutilXML deserializa o XML concatenado do wevtutil em WinEvent,
// mantendo só os eventos com since < TimeCreated <= until (until zero = sem
// teto). Devolve também quantos <Event> vieram no total e se algum era
// anterior/igual a since (sawOld) — pra detecção de teto do /c:.
// fields, se não vazio, é a whitelist de campos do EventData no rawMessage.
func parseWevtutilXML(data []byte, since, until time.Time, fields []string) ([]WinEvent, int, bool, error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, 0, false, nil
	}

	// Remove a declaração de namespace para simplificar o parsing
	data = bytes.ReplaceAll(data,
		[]byte("xmlns='http://schemas.microsoft.com/win/2004/08/events/event'"),
		[]byte(""))
	data = bytes.ReplaceAll(data,
		[]byte(`xmlns="http://schemas.microsoft.com/win/2004/08/events/event"`),
		[]byte(""))

	// wevtutil outputs <Event> elements concatenados sem root — envolve em <root>
	wrapped := append([]byte("<root>"), append(data, []byte("</root>")...)...)

	var root struct {
		XMLName xml.Name    `xml:"root"`
		Events  []wevtEvent `xml:"Event"`
	}
	if err := xml.Unmarshal(wrapped, &root); err != nil {
		return nil, 0, false, fmt.Errorf("parse wevtutil xml: %w", err)
	}

	allowed := make(map[string]bool, len(fields))
	for _, f := range fields {
		allowed[f] = true
	}

	sawOld := false
	events := make([]WinEvent, 0, len(root.Events))
	for _, e := range root.Events {
		t, err := parseEventTime(e.System.TimeCreated.SystemTime)
		if err != nil {
			continue
		}
		if !t.After(since) {
			sawOld = true
			continue
		}
		if !until.IsZero() && t.After(until) {
			continue
		}
		events = append(events, toWinEvent(e, allowed))
	}

	return events, len(root.Events), sawOld, nil
}

// ── Cursor / ciclo de coleta ─────────────────────────────────────────────

const (
	winEventsInterval     = time.Hour
	winEventsFirstRunBack = 24 * time.Hour     // cursor vazio (1ª execução após o update)
	winEventsMaxLookback  = 7 * 24 * time.Hour // máquina desligada por semanas
	// winEventsSafetyLag: a janela de cada ciclo termina em "agora menos
	// isto" — margem pra evento gravado no log com pequeno atraso em
	// relação ao próprio TimeCreated.
	winEventsSafetyLag = time.Minute
)

// winEventsStartJitter: espera aleatória de 0 a 10 min antes do 1º ciclo.
func winEventsStartJitter() time.Duration {
	return time.Duration(rand.Int64N(int64(10 * time.Minute)))
}

// effectiveSince normaliza o cursor salvo: vazio/ilegível → 24h atrás;
// muito antigo → 7 dias; no futuro (relógio da máquina estava errado e foi
// corrigido) → 24h atrás, senão a coleta ficaria parada até o relógio
// alcançar o cursor.
func effectiveSince(cursor time.Time, now time.Time) time.Time {
	switch {
	case cursor.IsZero(), cursor.After(now):
		return now.Add(-winEventsFirstRunBack)
	case now.Sub(cursor) > winEventsMaxLookback:
		return now.Add(-winEventsMaxLookback)
	default:
		return cursor
	}
}

func parseCursor(s string) time.Time {
	if s == "" {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return time.Time{}
	}
	return t
}

// runWinEventsCycle é um ciclo completo: coleta a janela (cursor, agora -
// winEventsSafetyLag], envia e devolve o cursor novo = fim da janela. Só
// avança depois do envio aceito pelo servidor — falha de coleta (todas as
// consultas) ou de envio devolve o cursor antigo intacto e o próximo ciclo
// tenta a mesma janela de novo. Janelas são contíguas e o filtro é
// "since < t <= until", então nenhum evento cai em duas janelas nem entre
// elas. Nunca anda pra trás.
func runWinEventsCycle(
	cursor, now time.Time,
	collect func(since, until time.Time) ([]WinEvent, error),
	send func([]WinEvent) error,
) (time.Time, error) {
	since := effectiveSince(cursor, now)
	until := now.Add(-winEventsSafetyLag)
	if !until.After(since) {
		return cursor, nil // janela vazia (ciclos colados) — nada a fazer
	}

	events, err := collect(since, until)
	if err != nil {
		return cursor, fmt.Errorf("coleta: %w", err)
	}
	if err := send(events); err != nil {
		return cursor, fmt.Errorf("envio de %d eventos: %w", len(events), err)
	}
	return until, nil
}

// errWinEventsRejected: servidor respondeu, mas não aceitou o lote.
var errWinEventsRejected = errors.New("servidor rejeitou os eventos")

// sendEvents envia os eventos coletados ao servidor. Status não-2xx é erro
// (antes era ignorado — um 401/500 contava como enviado).
func (a *Agent) sendEvents(events []WinEvent) error {
	if len(events) == 0 {
		return nil
	}
	payload := EventsPayload{
		MachineID: a.cfg.MachineID,
		Token:     a.cfg.Token,
		Events:    events,
	}
	resp, err := a.post("/api/win-events", payload)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%w: HTTP %d", errWinEventsRejected, resp.StatusCode)
	}
	return nil
}
