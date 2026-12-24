package main

import (
	"fmt"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// webcam_holder_windows.go descobre QUAL programa está segurando a webcam quando
// a captura falha com "em uso" (HRESULT 0xC00D3704) e sabe encerrá-lo a pedido
// do operador. O Windows não oferece uma consulta direta de "quem tem a câmera",
// então lemos o registro de uso de câmera (CapabilityAccessManager\ConsentStore\
// webcam) em HKLM e em todas as hives de usuário carregadas: um app com
// LastUsedTimeStop==0 está usando a câmera AGORA. Apps que NÃO passam pelo
// framework do Windows (Intelbras/DVR via DirectShow ou SDK próprio) não
// aparecem ali -- aí a identificação falha com elegância (nome vazio, sem botão
// de matar) em vez de apontar o programa errado. Mesma lógica validada ao vivo
// em deploy/find-camera-holder.ps1.

// cameraUser é um app que aparece no ConsentStore de câmera. display é o nome
// mostrado ao operador; exePath é o caminho do executável ("" para app
// empacotado -- sem caminho, não dá pra casar com um processo nem matar).
type cameraUser struct {
	display string
	exePath string
}

// Indireções testáveis (mesmo padrão de newWebcamCapturerFn): a lógica de
// decisão (cameraHolder) é unit-testada com stubs; as três funções Win32 abaixo
// são finas e exercitadas em máquina real.
var (
	cameraHolderFn         = cameraHolder
	webcamConsentHoldersFn = webcamConsentHolders
	runningProcessesFn     = runningProcesses
	killProcessFn          = killProcess
	processImagePathFn     = processImagePath
	terminateProcessFn     = terminateProcess
)

// cameraHolder devolve o programa que segura a câmera agora e, se achar o
// processo correspondente, seu PID e o caminho do exe. pid==0 (e exePath=="")
// quando o holder não é um exe rastreável (app empacotado, ou processo não
// encontrado/não abrível) -- o painel mostra o nome mas não oferece encerrar.
// O exePath volta pra killProcess reconfirmar a identidade do PID antes de matar
// (o PID pode ter sido reciclado nesse meio-tempo).
func cameraHolder() (name string, pid uint32, exePath string) {
	holders := webcamConsentHoldersFn()
	if len(holders) == 0 {
		return "", 0, ""
	}
	procs := runningProcessesFn()
	for _, h := range holders {
		if h.exePath == "" {
			continue
		}
		for p, path := range procs {
			if strings.EqualFold(path, h.exePath) {
				return h.display, p, h.exePath
			}
		}
	}
	// Holder conhecido mas sem processo casado: devolve o nome (sem PID).
	return holders[0].display, 0, ""
}

const consentWebcamSubpath = `SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\webcam`

// webcamConsentHolders lê o ConsentStore de câmera em HKLM + em cada hive de
// usuário (HKEY_USERS) e devolve os apps com LastUsedTimeStop==0.
func webcamConsentHolders() []cameraUser {
	var out []cameraUser
	collectConsentHolders(registry.LOCAL_MACHINE, consentWebcamSubpath, &out)
	if users, err := registry.OpenKey(registry.USERS, "", registry.ENUMERATE_SUB_KEYS); err == nil {
		sids, _ := users.ReadSubKeyNames(-1)
		users.Close()
		for _, sid := range sids {
			if strings.HasSuffix(sid, "_Classes") {
				continue
			}
			collectConsentHolders(registry.USERS, sid+`\`+consentWebcamSubpath, &out)
		}
	}
	return out
}

// collectConsentHolders lê os dois níveis do ConsentStore de câmera: apps
// empacotados (subchaves diretas de 'webcam', nome = PFN) e não empacotados
// (subchaves de 'webcam\NonPackaged', nome = caminho do exe com '#' no lugar
// de '\').
func collectConsentHolders(root registry.Key, path string, out *[]cameraUser) {
	readConsentLevel(root, path, false, out)
	readConsentLevel(root, path+`\NonPackaged`, true, out)
}

func readConsentLevel(root registry.Key, path string, nonpackaged bool, out *[]cameraUser) {
	k, err := registry.OpenKey(root, path, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return
	}
	names, _ := k.ReadSubKeyNames(-1)
	k.Close()
	for _, name := range names {
		// No nível empacotado, 'NonPackaged' é um container, não um app.
		if !nonpackaged && strings.EqualFold(name, "NonPackaged") {
			continue
		}
		sub, err := registry.OpenKey(root, path+`\`+name, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		stop, _, err := sub.GetIntegerValue("LastUsedTimeStop")
		sub.Close()
		if err != nil || stop != 0 { // sem o valor, ou já parou de usar: ignora
			continue
		}
		*out = append(*out, decodeConsentApp(name, nonpackaged))
	}
}

// decodeConsentApp traduz o nome da subchave do ConsentStore num cameraUser.
func decodeConsentApp(name string, nonpackaged bool) cameraUser {
	if !nonpackaged {
		return cameraUser{display: friendlyPackagedName(name), exePath: ""}
	}
	p := strings.ReplaceAll(name, "#", `\`)
	return cameraUser{display: filepath.Base(p), exePath: p}
}

// friendlyPackagedName tira o hash do publisher do PFN
// (Microsoft.WindowsCamera_8wekyb3d8bbwe -> Microsoft.WindowsCamera).
func friendlyPackagedName(pfn string) string {
	if i := strings.Index(pfn, "_"); i > 0 {
		return pfn[:i]
	}
	return pfn
}

// runningProcesses devolve pid -> caminho completo do executável de cada
// processo abrível. Processos que não abrem (SYSTEM/elevados sob um companion
// de integridade média) ficam de fora -- a câmera é segurada por um app de
// usuário nos casos que importam (Zoom/Teams/TeamViewer/AnyDesk/OBS).
func runningProcesses() map[uint32]string {
	out := map[uint32]string{}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return out
	}
	defer windows.CloseHandle(snap) //nolint:errcheck
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		if e.ProcessID == 0 {
			continue
		}
		if path := processImagePath(e.ProcessID); path != "" {
			out[e.ProcessID] = path
		}
	}
	return out
}

// processImagePath devolve o caminho completo do exe de um PID, ou "" se não
// conseguir abrir/consultar (procQueryFullProcessImageNameW: activity_windows.go).
func processImagePath(pid uint32) string {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(h) //nolint:errcheck
	buf := make([]uint16, windows.MAX_PATH)
	size := uint32(len(buf))
	r, _, _ := procQueryFullProcessImageNameW.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if r == 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:size])
}

// killProcess encerra o processo do holder da câmera. Só é chamado com um PID
// que o próprio agent identificou (nunca um PID vindo do painel). Antes de
// matar, RECONFIRMA que o PID ainda aponta pro mesmo exe (expectPath): entre a
// detecção do holder e aqui, o processo pode ter saído e o SO reciclado o PID
// pra outro processo -- sem essa checagem, mataríamos o processo errado numa
// máquina de loja (TOCTOU). Se não houver caminho esperado, não der pra
// reconsultar, ou o caminho não bater, NÃO mata.
func killProcess(pid uint32, expectPath string) error {
	if expectPath == "" {
		return fmt.Errorf("pid %d sem caminho esperado pra reconfirmar antes de encerrar", pid)
	}
	actual := processImagePathFn(pid)
	if actual == "" {
		return fmt.Errorf("pid %d não pôde ser reconfirmado antes de encerrar", pid)
	}
	if !strings.EqualFold(actual, expectPath) {
		return fmt.Errorf("pid %d agora é %q, não %q; não encerrado", pid, actual, expectPath)
	}
	return terminateProcessFn(pid)
}

// terminateProcess encerra um processo pelo PID (OpenProcess(TERMINATE) +
// TerminateProcess). Separado de killProcess pra reconfirmação de identidade ser
// testável sem tocar o SO.
func terminateProcess(pid uint32) error {
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return fmt.Errorf("OpenProcess(TERMINATE) pid %d: %w", pid, err)
	}
	defer windows.CloseHandle(h) //nolint:errcheck
	if err := windows.TerminateProcess(h, 1); err != nil {
		return fmt.Errorf("TerminateProcess pid %d: %w", pid, err)
	}
	return nil
}
