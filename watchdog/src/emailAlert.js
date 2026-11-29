'use strict';

// `to` vem sempre de process.env.ALERT_EMAIL_TO (configurado como app setting da Function,
// nunca hardcoded aqui nem em nenhum arquivo deste projeto).
async function sendIncidentEmail({ apiKey, to, vmName, action, diagnosis }) {
  const diagnosisHtml = diagnosis
    ? `<p><b>Diagnóstico da IA:</b></p><p>${diagnosis}</p>`
    : '<p>N quedas nas últimas 24h, diagnóstico de IA pausado por hoje — ver docs/incidentes/ manualmente.</p>';

  const html = `
    <h2>🚨 Watchdog — incidente em ${vmName}</h2>
    <p><b>Ação de recuperação tomada:</b> ${action}</p>
    ${diagnosisHtml}
  `;

  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: 'Watchdog Delirio Manager <onboarding@resend.dev>',
        to: [to],
        subject: `🚨 Watchdog — incidente detectado e recuperado em ${vmName}`,
        html,
      }),
    });
  } catch (err) {
    // Falha de rede ao chamar o Resend -- nunca deve derrubar a invocacao inteira (a
    // recuperacao/diagnostico ja rodaram, o e-mail e so a notificacao final). Mesmo
    // padrao dos modulos irmaos (healthCheck/recovery/diagnosticGather/
    // incidentKnowledgeBase): sempre logar, nunca engolir silenciosamente.
    console.error('[emailAlert] falha de rede ao enviar e-mail de incidente', err && err.message ? err.message : err);
    return { sent: false };
  }

  if (!res.ok) {
    console.error(`[emailAlert] Resend respondeu status nao-ok (${res.status})`);
  }

  return { sent: res.ok };
}

module.exports = { sendIncidentEmail };
