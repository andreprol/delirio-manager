import { useState, useEffect } from 'react'
import { api, getAdminSecret } from '../api'

// O texto dos comandos vem do servidor: o repositório é público e eles não
// podem aparecer aqui. No código ficam só o nome e onde colar cada um.
const COMMAND_INFO = {
  agent: {
    title: 'Agente (PC que vai ser monitorado)',
    hint:  'Cole no PowerShell aberto como administrador.',
  },
  dashboard: {
    title: 'Delirio Manager (PC de quem vai usar o painel)',
    hint:  'Cole no PowerShell normal, sem ser administrador. Depois, digite o admin secret em ⚙ Config: o comando não leva essa senha.',
  },
}

const COPIED_MS = 2000

export function InstallCommandsModal({ onClose }) {
  const hasAdminSecret = !!getAdminSecret()
  const [commands, setCommands] = useState(null)
  const [error,    setError]    = useState(null)

  useEffect(() => {
    if (!hasAdminSecret) return
    api.installCommands.list().then(setCommands).catch((e) => setError(e.message))
  }, [hasAdminSecret])

  function handleSaved(saved) {
    setCommands((prev) => prev.map((c) => (c.key === saved.key ? saved : c)))
  }

  return (
    <div className="modal-overlay">
      <div className="modal" role="dialog" aria-label="Comandos de instalação" style={{ width: 640, maxHeight: '85vh', overflowY: 'auto' }}>
        <h2 className="modal-title">Comandos de instalação</h2>

        {!hasAdminSecret && (
          <div className="test-result err">Para ver os comandos, configure o admin secret deste PC em ⚙ Config.</div>
        )}
        {error && <div className="test-result err">Não consegui carregar os comandos: {error}</div>}
        {hasAdminSecret && !commands && !error && <div>Carregando...</div>}

        {commands?.map((c) => <CommandItem key={c.key} item={c} onSaved={handleSaved} />)}

        <div className="modal-actions">
          <button className="btn btn-secondary" onClick={onClose}>Fechar</button>
        </div>
      </div>
    </div>
  )
}

function CommandItem({ item, onSaved }) {
  const info = COMMAND_INFO[item.key] || { title: item.key, hint: '' }
  const [draft,  setDraft]  = useState(null) // null = não está editando
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error,  setError]  = useState(null)

  useEffect(() => {
    if (!copied) return
    const id = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(id)
  }, [copied])

  function startEditing() {
    setError(null)
    setDraft(item.command || '')
  }

  function cancelEditing() {
    setError(null)
    setDraft(null)
  }

  async function handleCopy() {
    setError(null)
    try {
      await navigator.clipboard.writeText(item.command)
      setCopied(true)
    } catch {
      setError('Não consegui copiar. Selecione o texto e use Ctrl+C.')
    }
  }

  async function handleSave() {
    setSaving(true)
    setError(null)
    try {
      onSaved(await api.installCommands.save(item.key, draft.trim()))
      setDraft(null)
    } catch (e) {
      setError(`Não salvou: ${e.message}`)
    } finally {
      setSaving(false)
    }
  }

  const editing = draft !== null

  return (
    <section aria-label={info.title} style={{ marginBottom: 20 }}>
      <h3 style={{ fontSize: 13, fontWeight: 600 }}>{info.title}</h3>
      <p className="form-label">{info.hint}</p>

      {editing ? (
        <textarea
          className="form-input"
          aria-label={`Comando: ${info.title}`}
          rows={5}
          spellCheck={false}
          style={{ fontFamily: 'monospace', resize: 'vertical' }}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <pre style={{
          background: 'var(--bg-3)', color: 'var(--text)', padding: 10, borderRadius: 'var(--radius)',
          fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all', userSelect: 'text',
        }}>
          {item.command || 'Ainda não cadastrado.'}
        </pre>
      )}

      {error && <div className="test-result err" style={{ marginTop: 8 }}>{error}</div>}

      <div className="modal-actions" style={{ alignItems: 'center' }}>
        {item.updatedAt && !editing && (
          <span style={{ fontSize: 11, color: 'var(--text-muted)', marginRight: 'auto' }}>
            Atualizado em {new Date(item.updatedAt).toLocaleString('pt-BR')}
          </span>
        )}
        {editing ? (
          <>
            <button className="btn btn-secondary" onClick={cancelEditing} disabled={saving}>Cancelar</button>
            <button className="btn btn-primary" onClick={handleSave} disabled={saving || !draft.trim()}>
              {saving ? 'Salvando...' : 'Salvar'}
            </button>
          </>
        ) : (
          <>
            <button className="btn btn-secondary" onClick={startEditing}>{item.command ? 'Editar' : 'Cadastrar'}</button>
            {item.command && (
              <button className="btn btn-primary" onClick={handleCopy}>{copied ? '✓ Copiado' : 'Copiar'}</button>
            )}
          </>
        )}
      </div>
    </section>
  )
}
