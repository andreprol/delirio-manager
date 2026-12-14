package main

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestCollectIPBanStatus(t *testing.T) {
	orig := queryIPBanServicesFn
	defer func() { queryIPBanServicesFn = orig }()

	cases := []struct {
		name      string
		states    []string
		err       error
		wantNil   bool
		ipban     string
		companion string
	}{
		{name: "ambos rodando", states: []string{"running", "running"}, ipban: "running", companion: "running"},
		{name: "ipban parado", states: []string{"stopped", "running"}, ipban: "stopped", companion: "running"},
		{name: "companion ausente", states: []string{"running", "absent"}, ipban: "running", companion: "absent"},
		{name: "nada instalado", states: []string{"absent", "absent"}, ipban: "absent", companion: "absent"},
		{name: "consulta indeterminada omite o campo", err: errIPBanStateUnknown, wantNil: true},
		{name: "erro de SCM omite o campo", err: errors.New("acesso negado"), wantNil: true},
		{name: "resposta incompleta omite o campo", states: []string{"running"}, wantNil: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			queryIPBanServicesFn = func(names ...string) ([]string, error) {
				if len(names) != 2 || names[0] != ipbanServiceName || names[1] != ipbanCompanionName {
					t.Fatalf("servicos consultados inesperados: %v", names)
				}
				return tc.states, tc.err
			}
			got := collectIPBanStatus()
			if tc.wantNil {
				if got != nil {
					t.Fatalf("esperava nil, veio %+v", got)
				}
				return
			}
			if got == nil || got.IPBan != tc.ipban || got.Companion != tc.companion {
				t.Fatalf("got %+v, want ipban=%s companion=%s", got, tc.ipban, tc.companion)
			}
		})
	}
}

func TestHeartbeatPayloadIPBanJSON(t *testing.T) {
	b, err := json.Marshal(HeartbeatPayload{IPBan: &IPBanStatus{IPBan: "running", Companion: "stopped"}})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	ib, ok := m["ipban"].(map[string]any)
	if !ok || ib["ipban"] != "running" || ib["companion"] != "stopped" {
		t.Fatalf("campo ipban errado no JSON: %s", b)
	}

	b, _ = json.Marshal(HeartbeatPayload{})
	fresh := map[string]any{}
	if err := json.Unmarshal(b, &fresh); err != nil {
		t.Fatal(err)
	}
	if _, present := fresh["ipban"]; present {
		t.Fatalf("ipban nil deveria ser omitido: %s", b)
	}
}

// Consulta real ao SCM, sem elevacao (os testes rodam como usuario comum).
func TestQueryWindowsServiceStatesReal(t *testing.T) {
	// RpcSs (Remote Procedure Call) roda em todo Windows e nunca para.
	got, err := queryWindowsServiceStates("DelirioTesteServicoQueNaoExiste123", "RpcSs")
	if err != nil {
		t.Fatalf("erro inesperado: %v", err)
	}
	if len(got) != 2 || got[0] != ipbanStateAbsent || got[1] != ipbanStateRunning {
		t.Fatalf("got %v, want [absent running]", got)
	}
}
