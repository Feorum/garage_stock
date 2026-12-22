import { MessageSquare } from 'lucide-preact';
import { useState } from 'preact/hooks';
import type { ChangeState } from './mechanic-board-model';
import { instantLabel, type MechanicComment } from './shift-model';

export function SavedComments({ comments }: { comments?: MechanicComment[] }) {
  if (!comments?.length) return null;
  return <ul class="mb-comment-list">
    {comments.map(comment => <li key={comment.id}>
      <strong>{comment.author}</strong> · <time dateTime={comment.created_at}>{instantLabel(comment.created_at)}</time>
      <p>{comment.note}</p>
    </li>)}
  </ul>;
}

export function CommentForm({ orderId, comments, state, locked, send, retry }: {
  orderId: string;
  comments?: MechanicComment[];
  state?: ChangeState;
  locked: boolean;
  send(note: string): Promise<boolean>;
  retry(state: ChangeState): Promise<boolean>;
}) {
  const [note, setNote] = useState(state?.change.action === 'comment' ? state.change.note : '');
  const [sent, setSent] = useState(false);
  const [open, setOpen] = useState(state?.status === 'unknown');
  const pending = state?.status === 'pending';
  const uncertain = state?.status === 'unknown';
  const field = 'mb-comment-' + orderId;
  return <details class="mb-comments" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary aria-label="Отправить комментарий"><MessageSquare size={17} aria-hidden="true" />Комментарий</summary>
    <form onSubmit={async event => {
      event.preventDefault();
      if (locked || pending || !note.trim()) return;
      const saved = uncertain ? await retry(state) : await send(note);
      if (saved) {
        setNote('');
        setSent(true);
      }
    }}>
      <label for={field}>Комментарий владельцу</label>
      <textarea id={field} maxLength={2000} value={note} disabled={pending || uncertain}
        onInput={event => {
          setSent(false);
          setNote(event.currentTarget.value);
        }} />
      <button class="button button-primary" type="submit" disabled={locked || pending || !note.trim()}>
        {uncertain ? 'Проверить отправку' : 'Отправить комментарий'}
      </button>
      {pending && <p role="status">Отправляем комментарий…</p>}
      {sent && <p role="status" class="mb-notice">Комментарий отправлен.</p>}
      {!pending && state?.message && <p class="mb-feedback" role="status">{state.message}</p>}
    </form>
    <SavedComments comments={comments} />
  </details>;
}
