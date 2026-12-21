package main

import (
	"testing"

	"golang.org/x/sys/windows/svc"
)

func TestServiceAccepts(t *testing.T) {
	if got := serviceAccepts(false); got != svc.AcceptStop|svc.AcceptShutdown {
		t.Errorf("flag desligada: %v, want Stop|Shutdown (comportamento de sempre)", got)
	}
	if got := serviceAccepts(true); got != svc.AcceptStop {
		t.Errorf("flag ligada: %v, want só Stop (fica vivo até o fim do desligamento)", got)
	}
}
