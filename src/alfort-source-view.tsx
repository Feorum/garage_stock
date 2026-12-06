import { alfortColumns, alfortCompletion, sourceText, type AlfortSource } from './alfort-source';
import './alfort-source.css';

function highlightedNote(note: string) {
  return note.split(/((?<!\p{L})(?:не\s+)?(?:в\s+)?подарок(?!\p{L}))/iu)
    .map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part);
}

export function AlfortConditions({ source }: { source: AlfortSource }) {
  const notes = [
    ['G · Оклейка', source.wrapping_note],
    ['H · Тонировка', source.tint_note],
  ].map(([label, note]) => ({
    label, text: sourceText(note).replace(/^До сверки с каталогом · \d{2}\.\d{2}\.\d{4}\r?\n/u, '').trim(),
  })).filter(item => item.text);
  if (!notes.length) return null;
  return <section class="alfort-conditions" aria-label="Условия из таблицы">
    <h3>Условия из таблицы</h3>
    <dl>{notes.map(({ label, text }) => <div key={label}>
      <dt>{label}</dt>
      <dd>{highlightedNote(text)}</dd>
    </div>)}</dl>
  </section>;
}

export function AlfortFields({ source }: { source: AlfortSource }) {
  return <dl class="alfort-fields">
    {alfortColumns.map(([column, key, label]) => {
      const value = key === 'completion' ? alfortCompletion(source[key]) : sourceText(source[key]);
      const note = key === 'wrapping' ? source.wrapping_note : key === 'tint' ? source.tint_note : undefined;
      return <div key={column} data-alfort-column={column}>
        <dt><span class="alfort-column">{column}</span>{label}</dt>
        <dd class={value ? undefined : 'alfort-empty'}>{value || 'Пусто'}
          {note && <div class="alfort-cell-note"><b>Заметка {column}</b>{highlightedNote(note)}</div>}
        </dd>
      </div>;
    })}
  </dl>;
}

export function AlfortDetails({ source }: { source: AlfortSource }) {
  return <details class="alfort-source" data-alfort-source>
    <summary>Данные GPT ALFORT</summary>
    <AlfortFields source={source} />
  </details>;
}

export function AlfortPreview({ source, id }: { source: AlfortSource; id: string }) {
  const fields = [
    ['Место', sourceText(source.location)],
    ['Готовность в таблице', alfortCompletion(source.completion)],
    ['Выдача / приезд', sourceText(source.handover)],
  ];
  return <span class="alfort-preview" id={id} data-alfort-preview>
    {fields.map(([label, value]) => <span key={label} class="alfort-preview-item">
      <span>{label}</span> <b>{value || 'Пусто'}</b>
    </span>)}
  </span>;
}
