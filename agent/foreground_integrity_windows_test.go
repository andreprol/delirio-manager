package main

import "testing"

func TestIntegrityRIDElevated(t *testing.T) {
	cases := []struct {
		name string
		rid  uint32
		want bool
	}{
		{"untrusted", 0x0000, false},
		{"low (sandbox)", 0x1000, false},
		{"medium (usuário comum)", 0x2000, false},
		{"high (admin elevado)", securityMandatoryHighRID, true},
		{"system", 0x4000, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := integrityRIDElevated(c.rid); got != c.want {
				t.Errorf("integrityRIDElevated(0x%X) = %v, want %v", c.rid, got, c.want)
			}
		})
	}
}
