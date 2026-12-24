package main

import (
	"encoding/json"
	"testing"
)

func TestWebcamStatusMessageHolder(t *testing.T) {
	var m map[string]string
	if err := json.Unmarshal(webcamStatusMessageHolder(webcamStateInUse, "", "Zoom.exe", 4321), &m); err != nil {
		t.Fatal(err)
	}
	if m["state"] != "in-use" || m["holder"] != "Zoom.exe" || m["holderPid"] != "4321" {
		t.Fatalf("mensagem in-use com holder = %v", m)
	}
	// Sem holder: os campos não aparecem (não poluir estados que não têm dono).
	var m2 map[string]string
	_ = json.Unmarshal(webcamStatusMessageHolder(webcamStateNoCamera, "", "", 0), &m2)
	if _, ok := m2["holder"]; ok {
		t.Error("no-camera não deve trazer holder")
	}
	if _, ok := m2["holderPid"]; ok {
		t.Error("no-camera não deve trazer holderPid")
	}
}

func TestDecodeConsentApp(t *testing.T) {
	// Não empacotado: o nome da subchave é o caminho do exe com '#' no lugar de '\'.
	np := decodeConsentApp(`C:#Program Files#Zoom#bin#Zoom.exe`, true)
	if np.exePath != `C:\Program Files\Zoom\bin\Zoom.exe` {
		t.Errorf("exePath = %q, quer C:\\Program Files\\Zoom\\bin\\Zoom.exe", np.exePath)
	}
	if np.display != "Zoom.exe" {
		t.Errorf("display = %q, quer Zoom.exe", np.display)
	}
	// Empacotado (PFN): sem caminho de exe, display sem o hash do publisher.
	pk := decodeConsentApp("Microsoft.WindowsCamera_8wekyb3d8bbwe", false)
	if pk.exePath != "" {
		t.Errorf("app empacotado não tem exePath, veio %q", pk.exePath)
	}
	if pk.display != "Microsoft.WindowsCamera" {
		t.Errorf("display = %q, quer Microsoft.WindowsCamera", pk.display)
	}
}

func TestCameraHolder(t *testing.T) {
	origHolders, origProcs := webcamConsentHoldersFn, runningProcessesFn
	t.Cleanup(func() { webcamConsentHoldersFn, runningProcessesFn = origHolders, origProcs })

	zoom := cameraUser{display: "Zoom.exe", exePath: `C:\Program Files\Zoom\bin\Zoom.exe`}
	teams := cameraUser{display: "Microsoft.Teams", exePath: ""} // empacotado, sem PID

	t.Run("casa holder com processo e devolve o PID", func(t *testing.T) {
		webcamConsentHoldersFn = func() []cameraUser { return []cameraUser{zoom} }
		runningProcessesFn = func() map[uint32]string {
			return map[uint32]string{4: `C:\Windows\explorer.exe`, 4321: `C:\Program Files\Zoom\bin\Zoom.exe`}
		}
		name, pid, exe := cameraHolder()
		if name != "Zoom.exe" || pid != 4321 || exe != zoom.exePath {
			t.Fatalf("cameraHolder = %q/%d/%q, quer Zoom.exe/4321/%q", name, pid, exe, zoom.exePath)
		}
	})

	t.Run("nenhum holder no registro", func(t *testing.T) {
		webcamConsentHoldersFn = func() []cameraUser { return nil }
		runningProcessesFn = func() map[uint32]string { return nil }
		if name, pid, exe := cameraHolder(); name != "" || pid != 0 || exe != "" {
			t.Fatalf("sem holder deve dar \"\"/0/\"\", veio %q/%d/%q", name, pid, exe)
		}
	})

	t.Run("holder conhecido mas sem processo casado: nome sem PID", func(t *testing.T) {
		webcamConsentHoldersFn = func() []cameraUser { return []cameraUser{zoom} }
		runningProcessesFn = func() map[uint32]string { return map[uint32]string{4: `C:\Windows\explorer.exe`} }
		name, pid, exe := cameraHolder()
		if name != "Zoom.exe" || pid != 0 || exe != "" {
			t.Fatalf("holder sem processo = %q/%d/%q, quer Zoom.exe/0/\"\"", name, pid, exe)
		}
	})

	t.Run("app empacotado não vira alvo de kill (PID 0)", func(t *testing.T) {
		webcamConsentHoldersFn = func() []cameraUser { return []cameraUser{teams} }
		runningProcessesFn = func() map[uint32]string { return map[uint32]string{900: `C:\qualquer.exe`} }
		name, pid, exe := cameraHolder()
		if name != "Microsoft.Teams" || pid != 0 || exe != "" {
			t.Fatalf("empacotado = %q/%d/%q, quer Microsoft.Teams/0/\"\"", name, pid, exe)
		}
	})
}

// Segurança (TOCTOU): entre detectar o holder e matar, o PID pode ter sido
// reciclado. killProcess reconfirma o caminho do exe pelo PID e só mata se bater.
func TestKillProcessReconfirmaIdentidade(t *testing.T) {
	origPath, origTerm := processImagePathFn, terminateProcessFn
	t.Cleanup(func() { processImagePathFn, terminateProcessFn = origPath, origTerm })

	t.Run("caminho bate (ignora caixa): mata", func(t *testing.T) {
		processImagePathFn = func(uint32) string { return `C:\Program Files\Zoom\bin\Zoom.exe` }
		var killed uint32
		terminateProcessFn = func(pid uint32) error { killed = pid; return nil }
		if err := killProcess(4321, `c:\program files\zoom\bin\zoom.exe`); err != nil {
			t.Fatalf("erro inesperado: %v", err)
		}
		if killed != 4321 {
			t.Fatalf("matou pid %d, quer 4321", killed)
		}
	})

	t.Run("PID reciclado (caminho mudou): NÃO mata", func(t *testing.T) {
		processImagePathFn = func(uint32) string { return `C:\Windows\System32\svchost.exe` }
		killed := false
		terminateProcessFn = func(uint32) error { killed = true; return nil }
		if err := killProcess(4321, `C:\Program Files\Zoom\bin\Zoom.exe`); err == nil {
			t.Fatal("esperava erro quando o PID mudou de dono")
		}
		if killed {
			t.Fatal("NÃO pode matar PID que mudou de identidade")
		}
	})

	t.Run("não reconsegue o caminho: NÃO mata", func(t *testing.T) {
		processImagePathFn = func(uint32) string { return "" }
		killed := false
		terminateProcessFn = func(uint32) error { killed = true; return nil }
		if err := killProcess(4321, `C:\Program Files\Zoom\bin\Zoom.exe`); err == nil {
			t.Fatal("esperava erro quando não dá pra reconfirmar")
		}
		if killed {
			t.Fatal("sem reconfirmação NÃO pode matar")
		}
	})

	t.Run("sem caminho esperado: NÃO mata", func(t *testing.T) {
		processImagePathFn = func(uint32) string { return `C:\qualquer.exe` }
		killed := false
		terminateProcessFn = func(uint32) error { killed = true; return nil }
		if err := killProcess(4321, ""); err == nil {
			t.Fatal("esperava erro sem caminho esperado")
		}
		if killed {
			t.Fatal("sem caminho esperado NÃO pode matar")
		}
	})
}
