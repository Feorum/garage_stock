import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { alfortColumns, sourceText, type AlfortSource } from './alfort-source';
import { AlfortFields } from './alfort-source-view';
import { sheetRowStatus } from './alfort-order-journal';
import './owner-alfort-mirror.css';

type OrderSnapshot = {
  vehicle: string;
  order_number: string;
  planned_date?: string;
  closed_at?: string;
  instructions?: string;
  tasks: { name: string; status: string; people: { name: string; status: string }[] }[];
};

export type AlfortMirrorRow = {
  id: string;
  row_number: number;
  raw: AlfortSource & { date_display?: string };
  state: 'planned' | 'completed' | 'review' | 'removed';
  order_id?: string | null;
  intake_id?: string | null;
  order_snapshot?: OrderSnapshot | null;
  issues: string[];
};
export type AlfortMirrorData = {
  rows: AlfortMirrorRow[];
  source_id: string | null;
  complete_read_at: string | null;
  cutover_active: boolean;
};

const issueLabel: Record<string, string> = {
  ALFORT_UNPUBLISHED: 'Заказ ещё не передан механикам. Сверьте заявку и причины проверки в подключении таблицы.',
  ALFORT_CHECKBOX_CONFLICT: 'Галочка и состояние заказа в приложении расходятся. Заказ и его работы требуют сверки.',
  SOURCE_IDENTITY_CHANGED: 'Сверьте дату и VIN с ранее связанным заказом.',
  ALFORT_APPLICATION_IDENTITY_CHANGED: 'Дата или VIN в приложении отличаются от строки таблицы.',
  DUPLICATE_SOURCE_OBSERVATION: 'Несколько строк с одинаковой датой и VIN.',
  INVALID_PLANNED_DATE: 'В строке нет полной даты.',
  INVALID_VIN: 'Проверьте VIN.',
  UNKNOWN_WRAPPING_WORK: 'Уточните работы по оклейке.',
  UNKNOWN_TINT_WORK: 'Уточните работы по тонировке.',
  INVALID_SOURCE_LOCATION: 'Проверьте место.',
};
function displaySource(row: AlfortMirrorRow) {
  return row.raw.date_display === undefined ? row.raw : { ...row.raw, date: row.raw.date_display };
}

export function AlfortMirrorCard({ row, openOrder, dismiss }: {
  row: AlfortMirrorRow; openOrder: boolean; dismiss(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    return () => { dialog.close(); trigger?.focus({ preventScroll: true }); };
  }, []);
  const saved = row.order_snapshot;
  return <dialog ref={ref} class="owner-alfort-dialog" aria-labelledby="alfort-card-heading"
    onCancel={event => { event.preventDefault(); dismiss(); }}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <article>
      <header>
        <div>
          <h2 id="alfort-card-heading">{sourceText(row.raw.vehicle) || saved?.vehicle || 'Автомобиль не указан'}</h2>
          <p role={row.state === 'removed' ? 'status' : undefined}>{sheetRowStatus[row.state]}</p>
        </div>
        <button type="button" class="button" onClick={dismiss}>Закрыть</button>
      </header>
      {row.issues.length > 0 && <ul>{[...new Set(row.issues.map(issue => issueLabel[issue] || 'Сверьте поля исходной строки.'))]
        .map(issue => <li key={issue}>{issue}</li>)}</ul>}
      <AlfortFields source={displaySource(row)} />
      {saved && <section aria-label="Снимок заказа">
        <h3>{row.state === 'removed' ? 'Последний снимок заказа' : 'Заказ в приложении'}</h3>
        <p>{saved.order_number}{saved.planned_date && ' · ' + saved.planned_date}</p>
        {saved.instructions && <p>{saved.instructions}</p>}
        {saved.tasks.length > 0 && <ul>{saved.tasks.map((task, index) => <li key={index}>
          {task.name}{task.people?.length ? ' · ' + task.people.map(person => person.name).join(', ') : ''}
        </li>)}</ul>}
      </section>}
      {row.state !== 'removed' && (row.order_id && openOrder
        ? <a class="button" href={'#orders/' + encodeURIComponent(row.order_id)} onClick={dismiss}>Открыть заказ</a>
        : row.intake_id && <a class="button" href={'#orders/intake-' + encodeURIComponent(row.intake_id)
          + (row.state === 'review' ? '/review' : '')} onClick={dismiss}>Открыть заявку</a>)}
    </article>
  </dialog>;
}

export function OwnerAlfortMirror({ data, openRow, refresh, failed }: {
  data: AlfortMirrorData; openRow(id: string): void; refresh(): Promise<void>; failed: boolean;
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLocaleLowerCase('ru-RU');
  const visible = query ? data.rows.filter(row =>
    String(row.row_number) === query || [row.raw.vin, row.raw.vehicle, row.raw.manager_label, row.raw.date, row.raw.date_display]
      .some(value => sourceText(value).toLocaleLowerCase('ru-RU').includes(query))) : data.rows;
  if (data.cutover_active && !failed) return null;
  return <section class="owner-alfort-mirror" aria-label="GPT ALFORT · Оклейка">
    {failed && <p role="alert">Не удалось обновить зеркало GPT ALFORT.{' '}
      <button class="button" type="button" onClick={() => void refresh()}>Повторить</button></p>}
    {!data.cutover_active && <details class="owner-alfort-preview">
      <summary>Строки GPT ALFORT</summary>
      <label class="owner-alfort-filter">Поиск в таблице
        <input type="search" value={search} placeholder="VIN, автомобиль, дата или номер строки"
          onInput={event => setSearch(event.currentTarget.value)} />
      </label>
      <div class="owner-alfort-scroll" tabIndex={0} role="region" aria-label="Строки Google Sheets">
      <table>
        <caption>GPT ALFORT · Оклейка</caption>
        <thead><tr>{alfortColumns.map(([letter, , label]) => <th key={letter} scope="col">
          <span>{letter}</span>{letter === 'A' ? 'Дата' : label}
        </th>)}</tr></thead>
        <tbody>{visible.map(row => {
          const raw = displaySource(row);
          return <tr key={row.id} data-alfort-row={row.row_number} data-alfort-state={row.state}
            onClick={() => openRow(row.id)}>
            {alfortColumns.map(([letter, key]) => <td key={letter}>
              {key === 'vehicle'
                ? <button class="owner-alfort-open" type="button">
                  {sourceText(raw.vehicle) || 'Карточка строки'}
                </button>
                : key === 'completion' && ['TRUE', 'FALSE'].includes(sourceText(raw[key]).trim().toUpperCase())
                  ? <input type="checkbox" checked={sourceText(raw[key]).trim().toUpperCase() === 'TRUE'} disabled
                      aria-label={sheetRowStatus[row.state]} />
                  : sourceText(raw[key])}
              {letter === 'A' && <small class="row-index">№ {row.row_number}</small>}
              {key === 'vehicle' && <small>{sheetRowStatus[row.state]}</small>}
              {key === 'wrapping' && raw.wrapping_note && <small title={raw.wrapping_note}>Заметка</small>}
              {key === 'tint' && raw.tint_note && <small title={raw.tint_note}>Заметка</small>}
            </td>)}
          </tr>;
        })}</tbody>
      </table>
      </div>
      {query && !visible.length && <p>По запросу строк не найдено.</p>}
      {!data.rows.length && <p>В таблице нет заказов.</p>}
    </details>}
  </section>;
}
