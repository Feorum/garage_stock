import { alfortColumns, alfortCompletion, sourceText, type AlfortSource } from './alfort-source';
import './alfort-source.css';

export function AlfortFields({ source }: { source: AlfortSource }) {
  return <dl class="alfort-fields">
    {alfortColumns.map(([column, key, label]) => {
      const value = key === 'completion' ? alfortCompletion(source[key]) : sourceText(source[key]);
      return <div key={column} data-alfort-column={column}>
        <dt><span class="alfort-column">{column}</span>{label}</dt>
        <dd class={value ? undefined : 'alfort-empty'}>{value || 'Пусто'}</dd>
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
