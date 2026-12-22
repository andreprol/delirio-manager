//go:build windows

package main

import (
	"errors"
	"strings"
	"testing"
)

func TestFailureText(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{&stepError{"conferir o nome do computador", &duplicateNameError{"Bruno"}}, `nome "Bruno"`},
		{&stepError{"baixar o agente", errors.New("x")}, "(baixar o agente)"},
	}
	for _, c := range cases {
		if got := failureText(c.err); !strings.Contains(got, c.want) || !strings.Contains(got, "Chame o André") {
			t.Fatalf("got %q want %q", got, c.want)
		}
	}
}

func TestTextsForAgentOnlyDoesNotMentionShortcut(t *testing.T) {
	m := textsFor(true)
	if strings.Contains(m.title+m.start+m.done, "Escritório") {
		t.Fatalf("texto da Kione no instalador só agente: %+v", m)
	}
	if textsFor(false).title != "PC do Escritório" {
		t.Fatal("texto da Kione mudou")
	}
}
