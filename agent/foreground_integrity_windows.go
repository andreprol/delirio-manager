package main

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// foreground_integrity_windows.go: decide se a janela em FOCO na sessão do
// usuário é de integridade ALTA (app elevado: Gerenciador de Tarefas, diálogo
// de desinstalação, app "como administrador"). O companion do usuário roda em
// integridade MÉDIA e o UIPI descarta o SendInput dele nessas janelas, SEM
// erro -- por isso o serviço passa a sessão pro companion SYSTEM (acima do
// UIPI) quando o foreground é elevado (livehandoff_windows.go, AdminControl).
//
// A leitura é DIVIDIDA de propósito:
//   - companion do usuário (sessão interativa): só o PID da janela em foco
//     (foregroundWindowPID) -- GetForegroundWindow/GetWindowThreadProcessId
//     NÃO são barrados pelo UIPI, rodam em média integridade.
//   - serviço (SYSTEM): a integridade desse PID (pidIntegrityElevated).
//     Processo de média integridade NÃO consegue OpenProcessToken num processo
//     elevado (ler "pra cima" é negado -- mesmo motivo do Process Explorer
//     não-elevado mostrar "access denied" em processo elevado). SYSTEM lê
//     qualquer token. Ler a integridade no companion médio sempre falhava
//     justamente nas janelas elevadas que a feature existe pra pegar.

// securityMandatoryHighRID: SECURITY_MANDATORY_HIGH_RID. Integridade >= este é
// janela elevada (admin/SYSTEM); Medium (0x2000) é usuário comum.
const securityMandatoryHighRID = 0x3000

// integrityRIDElevated: RID de integridade >= High conta como elevado. Puro,
// testável -- a leitura Win32 fica em pidIntegrityElevated.
func integrityRIDElevated(rid uint32) bool {
	return rid >= securityMandatoryHighRID
}

// foregroundWindowPIDFn: indireção testável.
var foregroundWindowPIDFn = foregroundWindowPID

// foregroundWindowPID devolve o PID do processo dono da janela em foco na
// sessão do companion do usuário (0 se não há foco). GetForegroundWindow e
// GetWindowThreadProcessId rodam em média integridade -- o UIPI não barra ler
// o PID de uma janela elevada, só o token e o input. Roda NO companion do
// usuário (o serviço, sessão 0, não tem foreground).
func foregroundWindowPID() uint32 {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return 0
	}
	var pid uint32
	_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid))) //nolint:errcheck
	return pid
}

// pidIntegrityElevatedFn: indireção testável.
var pidIntegrityElevatedFn = pidIntegrityElevated

// pidIntegrityElevated lê a integridade do processo pid. known=false (pid 0, ou
// qualquer leitura falhou) é tratado como "não sei" pelo chamador -- NÃO troca
// de dono (conservador, fica no companion do usuário). DEVE rodar no serviço
// (SYSTEM): só o SYSTEM lê o token de um processo elevado; o companion médio
// recebe access-denied justamente nas janelas que importam.
func pidIntegrityElevated(pid uint32) (elevated bool, known bool) {
	if pid == 0 {
		return false, false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false, false
	}
	defer windows.CloseHandle(h) //nolint:errcheck
	var token windows.Token
	if err := windows.OpenProcessToken(h, windows.TOKEN_QUERY, &token); err != nil {
		return false, false
	}
	defer token.Close() //nolint:errcheck
	rid, err := tokenIntegrityRID(token)
	if err != nil {
		return false, false
	}
	return integrityRIDElevated(rid), true
}

// tokenIntegrityRID lê o RID de integridade de um token (TokenIntegrityLevel):
// a última sub-autoridade do SID de integridade obrigatória.
func tokenIntegrityRID(token windows.Token) (uint32, error) {
	var n uint32
	// 1ª chamada: só descobre o tamanho (erro de buffer esperado).
	_ = windows.GetTokenInformation(token, windows.TokenIntegrityLevel, nil, 0, &n) //nolint:errcheck
	if n == 0 {
		return 0, fmt.Errorf("GetTokenInformation(TokenIntegrityLevel) não devolveu tamanho")
	}
	buf := make([]byte, n)
	if err := windows.GetTokenInformation(token, windows.TokenIntegrityLevel, &buf[0], n, &n); err != nil {
		return 0, fmt.Errorf("GetTokenInformation(TokenIntegrityLevel): %w", err)
	}
	til := (*windows.Tokenmandatorylabel)(unsafe.Pointer(&buf[0]))
	sid := til.Label.Sid
	count := sid.SubAuthorityCount()
	if count == 0 {
		return 0, fmt.Errorf("SID de integridade sem sub-autoridade")
	}
	return sid.SubAuthority(uint32(count) - 1), nil
}
