package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
)

func TestShutdownArgs(t *testing.T) {
	tests := []struct {
		name  string
		flag  string
		delay int
		want  []string
	}{
		{"reboot imediato forca fechar apps", "/r", 0, []string{"/r", "/t", "0", "/f", "/c", "Delirio Manager: manutencao remota"}},
		{"shutdown com contagem nao repete /f", "/s", 30, []string{"/s", "/t", "30", "/c", "Delirio Manager: manutencao remota"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := shutdownArgs(tt.flag, tt.delay); !reflect.DeepEqual(got, tt.want) {
				t.Errorf("shutdownArgs(%q, %d) = %v, want %v", tt.flag, tt.delay, got, tt.want)
			}
		})
	}
}

type ackRecorder struct {
	mu   sync.Mutex
	acks []CommandAck
}

func (r *ackRecorder) list() []CommandAck {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]CommandAck(nil), r.acks...)
}

// newRebootTestAgent sobe um servidor fake que entrega `commands` no poll e
// grava os ACKs, e troca runShutdownFn por um mock que grava as chamadas.
func newRebootTestAgent(t *testing.T, commands []Command, shutdownErr error) (*Agent, *ackRecorder, *[][3]interface{}) {
	t.Helper()
	rec := &ackRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/commands/m1":
			_ = json.NewEncoder(w).Encode(CommandResponse{Commands: commands})
		case "/api/commands/ack":
			var ack CommandAck
			_ = json.NewDecoder(r.Body).Decode(&ack)
			rec.mu.Lock()
			rec.acks = append(rec.acks, ack)
			rec.mu.Unlock()
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	calls := &[][3]interface{}{}
	orig := runShutdownFn
	t.Cleanup(func() { runShutdownFn = orig })
	runShutdownFn = func(flag string, delay int) error {
		*calls = append(*calls, [3]interface{}{flag, delay, len(rec.list())}) // 3o = ACKs ja recebidos no disparo
		return shutdownErr
	}
	a := &Agent{cfg: &Config{ServerURL: srv.URL, MachineID: "m1", Token: "tok"}, client: srv.Client()}
	return a, rec, calls
}

func TestPollCommandsRebootFiresAfterBatchAcks(t *testing.T) {
	batch := []Command{{ID: "r1", Type: "reboot"}, {ID: "x1", Type: "tipo-inexistente"}}
	a, rec, calls := newRebootTestAgent(t, batch, nil)

	a.pollCommands()

	acks := rec.list()
	if len(acks) != 2 || acks[0].CommandID != "r1" || !acks[0].Success || acks[1].CommandID != "x1" {
		t.Fatalf("acks = %+v, want r1 sucesso e depois x1", acks)
	}
	if len(*calls) != 1 {
		t.Fatalf("shutdown chamado %d vezes, want 1", len(*calls))
	}
	if c := (*calls)[0]; c[0] != "/r" || c[1] != 0 || c[2] != 2 {
		t.Errorf("shutdown chamado com %v, want /r 0 depois dos 2 ACKs do lote", c)
	}
	if a.pendingRebootID != "" {
		t.Errorf("pendingRebootID = %q depois do disparo, want vazio", a.pendingRebootID)
	}
}

func TestPollCommandsWithoutRebootNeverShutsDown(t *testing.T) {
	a, _, calls := newRebootTestAgent(t, []Command{{ID: "x1", Type: "tipo-inexistente"}}, nil)

	a.pollCommands()

	if len(*calls) != 0 {
		t.Errorf("shutdown chamado %v sem comando reboot", *calls)
	}
}

func TestPollCommandsRebootFailureCorrectsAck(t *testing.T) {
	a, rec, calls := newRebootTestAgent(t, []Command{{ID: "r1", Type: "reboot"}}, errors.New("exit status 1190"))

	a.pollCommands()

	if len(*calls) != 1 {
		t.Fatalf("shutdown chamado %d vezes, want 1", len(*calls))
	}
	acks := rec.list()
	if len(acks) != 2 {
		t.Fatalf("acks = %+v, want sucesso e depois correcao de falha", acks)
	}
	if last := acks[1]; last.CommandID != "r1" || last.Success {
		t.Errorf("ack corretivo = %+v, want r1 com success=false", last)
	}
}

func TestPollCommandsCancelInSameBatchCancelsReboot(t *testing.T) {
	batch := []Command{{ID: "r1", Type: "reboot"}, {ID: "c1", Type: "cancel-shutdown"}}
	a, rec, calls := newRebootTestAgent(t, batch, nil)

	a.pollCommands()

	if len(*calls) != 0 {
		t.Errorf("shutdown chamado %v depois de cancel-shutdown no mesmo lote", *calls)
	}
	acks := rec.list()
	if len(acks) != 2 || !acks[1].Success {
		t.Errorf("acks = %+v, want cancel-shutdown com sucesso", acks)
	}
}

func TestPollCommandsDuplicateRebootFiresOnce(t *testing.T) {
	batch := []Command{{ID: "r1", Type: "reboot"}, {ID: "r2", Type: "reboot"}}
	a, rec, calls := newRebootTestAgent(t, batch, errors.New("falhou"))

	a.pollCommands()

	if len(*calls) != 1 {
		t.Fatalf("shutdown chamado %d vezes, want 1", len(*calls))
	}
	acks := rec.list()
	if len(acks) != 3 {
		t.Fatalf("acks = %+v, want r1, r2 e correcao", acks)
	}
	if last := acks[2]; last.CommandID != "r1" || last.Success {
		t.Errorf("ack corretivo = %+v, want r1 (o reboot que de fato ficou pendente) com falha", last)
	}
}
