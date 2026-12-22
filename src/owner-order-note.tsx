import { LockKeyhole, Pencil } from 'lucide-preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { isConflict, read } from './owner-model';
import type { GarageClient } from './shift-model';
import './owner-order-note.css';

interface Props { client: GarageClient; orderId: string; custom?: boolean }
interface Note { note: string; version: number }

export function OwnerOrderNote(props: Props) {
  return <NoteEditor key={String(!!props.custom) + props.orderId} {...props} />;
}

function NoteEditor({ client, orderId, custom = false }: Props) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<Note | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [message, setMessage] = useState('');
  const sending = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const request = useRef<{ id: string; version: number; note: string }>();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    setLoadError(false);
    read<Note>(client, 'garage_owner_order_note', { p_order_id: orderId, p_custom: custom })
      .then(value => {
        if (!value || typeof value.note !== 'string' || !Number.isInteger(value.version)) throw new Error();
        if (!current) return;
        setSaved(value);
        if (!conflict) setDraft(value.note);
      })
      .catch(() => { if (current) setLoadError(true); });
    return () => { current = false; };
  }, [client, orderId, custom, reload]);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!saved || sending.current || draft === saved.note) return;
    const note = draft;
    if (request.current?.note !== note || request.current.version !== saved.version) {
      request.current = { id: crypto.randomUUID(), note, version: saved.version };
    }
    sending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const value = await read<Note>(client, 'garage_save_owner_order_note', {
        p_order_id: orderId, p_custom: custom, p_expected_version: saved.version,
        p_note: note, p_request_id: request.current.id,
      });
      if (!value || value.note !== note || value.version !== saved.version + 1) throw new Error();
      if (mounted.current) {
        request.current = undefined;
        setSaved(value);
        setConflict(false);
        setEditing(false);
        setMessage('Комментарий сохранён.');
        requestAnimationFrame(() => editButton.current?.focus());
      }
    } catch (error) {
      if (!mounted.current) return;
      if (isConflict(error)) {
        setConflict(true);
        setSaved(null);
        setReload(n => n + 1);
      } else {
        setMessage('Не удалось подтвердить сохранение. Повторите попытку.');
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <section class="owner-order-note" aria-label="Комментарий владельца">
    <h3><LockKeyhole size={15} aria-hidden="true" />Личная заметка</h3>
    {!editing && <>
      {saved?.note && <p class="owner-saved-note">{saved.note}</p>}
      {saved && <button class="visit-text-action" ref={editButton} type="button" onClick={() => {
        setEditing(true);
        requestAnimationFrame(() => field.current?.focus());
      }}>
        <Pencil size={15} aria-hidden="true" />{saved.note ? 'Изменить заметку' : 'Добавить заметку'}
      </button>}
      {loadError ? <p role="alert">Не удалось загрузить комментарий. <button class="button" type="button" onClick={() => setReload(n => n + 1)}>Повторить</button></p>
        : <p class="note-feedback" role="status">{!saved ? 'Загружаем комментарий…' : message}</p>}
    </>}
    {editing && <form onSubmit={save}>
      <label>Комментарий владельца
        <textarea ref={field} rows={2} maxLength={4000} value={draft} disabled={!saved || busy}
          placeholder="Добавить комментарий…" onInput={e => { setDraft(e.currentTarget.value); setMessage(''); }} />
      </label>
      {conflict && saved && <div class="owner-order-note-conflict">
        <p>Комментарий изменился в другой сессии. Сохранённый текст</p>
        <blockquote>{saved.note || 'Пустой комментарий'}</blockquote>
      </div>}
      <div class="owner-order-note-actions">
        <span role="status">{loadError ? 'Не удалось загрузить комментарий.' :
          !saved ? 'Загружаем комментарий…' : busy ? 'Сохраняем…' : message}</span>
        {loadError ? <button class="button" type="button" onClick={() => setReload(n => n + 1)}>Повторить</button> :
          <button class="button" type="submit" disabled={!saved || busy || draft === saved.note}>
            {conflict ? 'Сохранить мой вариант' : 'Сохранить комментарий'}
          </button>}
        <button class="button" type="button" disabled={busy || !saved} onClick={() => {
          setDraft(saved?.note || ''); setConflict(false); setEditing(false); setMessage('');
          requestAnimationFrame(() => editButton.current?.focus());
        }}>Отмена</button>
      </div>
    </form>}
  </section>;
}
