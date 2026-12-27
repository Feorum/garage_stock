import { ArrowDown, ArrowUp, Plus, RotateCcw, X } from 'lucide-preact';
import { money } from '../pay-model';
import { calculate, DocumentIssue, line, reconciliation, reviewKey, type Draft, type WorkInput, type SupplyInput, type CustomerPart } from './model';
import { customerQuote, type DocumentOrder } from './order';

export type Change = (patch: Partial<Draft>) => void;
export function billSummary(order: DocumentOrder, draft: Draft) {
  if (draft.kind === 'contract') return {};
  try {
    const bill = calculate(draft);
    return { bill, check: reconciliation(order, draft, bill) };
  } catch (e) { return { error: e instanceof DocumentIssue ? e.message : 'Проверьте сумму.' }; }
}

function moved<T>(items: T[], index: number, offset: number) {
  const result = items.slice();
  result.splice(index + offset, 0, ...result.splice(index, 1));
  return result;
}

function RowButtons({ index, total, name, move, remove }: {
  index: number; total: number; name: string; move(step: number): void; remove(): void;
}) {
  const label = name + ' ' + (index + 1);
  return <div class="doc-row-buttons">
    {total > 1 && <>
      <button type="button" disabled={!index} aria-label={'Выше · ' + label} onClick={() => move(-1)}><ArrowUp size={15}/></button>
      <button type="button" disabled={index === total - 1} aria-label={'Ниже · ' + label} onClick={() => move(1)}><ArrowDown size={15}/></button>
    </>}
    <button class="doc-remove" type="button" aria-label={'Убрать · ' + label} onClick={remove}><X size={15}/></button>
  </div>;
}

function materials<T extends SupplyInput | CustomerPart>(items: T[], change: (rows: T[]) => void, blank: T) {
  const our = 'price' in blank;
  const title = our ? 'Материалы мастерской' : 'Материалы заказчика';
  return <section class="doc-materials" aria-label={title}>
    <h4>{our ? '3. Материалы мастерской' : '4. Материалы заказчика'}</h4>
    <p class="muted">{our ? 'Указывайте цену за единицу. Если материал входил в работу, уменьшите её стоимость.'
      : 'Эти позиции не влияют на сумму заказа.'}</p>
    {items.map((item, i) => {
      const field = (key: string, label: string, value: string, decimal = false) => <label>{label}
        <input aria-label={label + ' · ' + title + ' ' + (i + 1)} value={value}
          data-doc-field={(our ? 'supplies.' : 'parts.') + i + '.' + key}
          inputMode={decimal ? 'decimal' : 'text'} maxLength={decimal ? 13 : key === 'unit' ? 30 : 240} onInput={e => {
            const next = e.currentTarget.value;
            change(items.map((entry, n) => n === i ? { ...entry, [key]: next } : entry));
          }}/></label>;
      return <div key={i} class="doc-material">
        {field('name', 'Наименование', item.name)}
        {field('unit', 'Ед. изм.', item.unit)}
        {field('count', 'Количество', item.count, true)}
        {'price' in item ? field('price', 'Цена, BYN', item.price, true) : field('condition', 'Состояние', item.condition)}
        <RowButtons index={i} total={items.length} name={title} move={n => change(moved(items, i, n))}
          remove={() => change(items.filter((_, n) => n !== i))}/>
        {'price' in item && <small class="doc-material-total">Стоимость · {lineAmount(item, 'material')}</small>}
      </div>;
    })}
    <button class="visit-text-action" type="button" disabled={items.length >= 200} onClick={() => change([...items, blank])}>
      <Plus size={16}/>Добавить материал {our ? 'мастерской' : 'заказчика'}
    </button>
  </section>;
}
function lineAmount(item: WorkInput, type: 'material' | 'unit') {
  try {
    const n = line(item, type).kopeks;
    return n <= 999_999_999_999 ? money(n) : 'Слишком большая сумма';
  } catch { return 'Уточните цену и количество'; }
}

export function BillEditor({ order, draft, change }: { order: DocumentOrder; draft: Draft; change: Change }) {
  if (draft.kind === 'contract') return null;
  const invoice = draft.kind === 'invoice';
  const quote = customerQuote(order, draft.kind, draft.includePlanned);
  function work(i: number, patch: Partial<WorkInput>) {
    change({ works: draft.works.map((row, index) => i === index ? { ...row, ...patch } : row) });
  }
  function restore(planned: boolean) {
    if (draft.kind === 'contract') return;
    if (JSON.stringify(quote.lines) !== JSON.stringify(draft.works) &&
        !window.confirm('Заменить строки документа работами из заказа? Материалы и другие поля сохранятся.')) return;
    change({ works: customerQuote(order, draft.kind, planned).lines, includePlanned: planned, combineInvoice: false });
  }
  const eligible = quote.lines.length > 0;
  return <>
    <section class="edit-jobs">
      <div class="order-scope-heading">
        <h4>{invoice ? 'Работы в счёте' : '2. Выполненные работы'}</h4>
        <button type="button" class="visit-text-action" onClick={() => restore(draft.includePlanned)}>
          <RotateCcw size={15}/>Из заказа
        </button>
      </div>
      {invoice && !order.closed && order.jobs.some(row => !row.completed) &&
        <label class="doc-check"><input type="checkbox" checked={draft.includePlanned}
          onChange={e => restore(e.currentTarget.checked)}/>Включить запланированные работы</label>}
      {quote.grouped && <p class="muted">У заказа общая цена без распределения по работам.</p>}
      {!eligible && <p class="muted">{order.custom && !order.closed && !invoice
        ? 'Заказ-наряд доступен после закрытия кастомного заказа.' : 'В заказе пока нет выполненных работ.'}</p>}
      {draft.works.map((row, i) => {
        const original = quote.lines[i];
        return <div key={i} class="doc-job">
          <label>Работа {i + 1}<textarea rows={2} data-doc-field={'works.' + i + '.name'} maxLength={Math.max(500, original?.name.length ?? 0)}
            data-origin={row.name === original?.name ? 'order' : 'manual'}
            value={row.name} onInput={e => work(i, { name: e.currentTarget.value })}/></label>
          <label>{invoice ? 'Количество' : 'Элементов'}<input inputMode="numeric" maxLength={8} data-doc-field={'works.' + i + '.count'}
            value={row.count} onInput={e => work(i, { count: e.currentTarget.value })}/></label>
          <label>{invoice ? 'Цена за ед., BYN' : 'Стоимость, BYN'}<input inputMode="decimal" placeholder="Укажите цену" data-doc-field={'works.' + i + '.price'}
            data-origin={row.price && row.price === original?.price ? 'order' : 'manual'}
            maxLength={13} value={row.price} onInput={e => work(i, { price: e.currentTarget.value })}/></label>
          <RowButtons index={i} total={draft.works.length} name="Работа" move={n => change({ works: moved(draft.works, i, n) })}
            remove={() => change({ works: draft.works.filter((_, n) => n !== i), combineInvoice: draft.works.length > 2 && draft.combineInvoice })}/>
          {invoice && row.count !== '1' && <small class="doc-material-total">Стоимость · {lineAmount(row, 'unit')}</small>}
        </div>;
      })}
      <button class="visit-text-action" type="button" disabled={!eligible || draft.works.length >= 200}
        onClick={() => change({ works: [...draft.works, { name: '', count: '1', price: '' }] })}><Plus size={16}/>Добавить строку</button>
      {invoice && draft.works.length > 1 && <label class="doc-check">
        <input type="checkbox" checked={draft.combineInvoice} onChange={e => change({ combineInvoice: e.currentTarget.checked })}/>
        Объединить работы в одну строку счёта с общей ценой
      </label>}
      {!invoice && <p class="muted">Стоимость указана за всю работу, независимо от числа элементов.</p>}
    </section>
    {!invoice && <>
      {materials(draft.supplies, supplies => change({ supplies }), { name: '', unit: '', count: '1', price: '' })}
      {materials(draft.parts, parts => change({ parts }), { name: '', unit: '', count: '1', condition: '' })}
      <label class="doc-check"><input type="checkbox" data-doc-field="document.inspected" checked={draft.inspected} onChange={e => change({ inspected: e.currentTarget.checked })}/>
        Контроль качества, комплектности и технического состояния проведён</label>
    </>}
  </>;
}

export function Comparison({ order, draft, change }: { order: DocumentOrder; draft: Draft; change: Change }) {
  const { bill, check, error } = billSummary(order, draft);
  const completed = customerQuote(order, 'workOrder').target;
  const show = (v: number | null) => v == null ? 'Неизвестно' : money(v);
  if (!bill || !check) return <p role="status">{error}</p>;
  const delta = check.delta;
  return <section class="doc-comparison" aria-label="Сверка с заказом">
    <dl class="visit-value-list" aria-live="polite">
      <div><dt>Весь заказ</dt><dd>{show(check.original)}</dd></div>
      {order.jobs.some(job => !job.completed) && <div><dt>Выполненные работы</dt><dd>{show(completed)}</dd></div>}
      <div><dt>В документе</dt><dd>{show(bill.total)}</dd></div>
      <div class={delta ? 'doc-difference' : ''}><dt>Разница с заказом</dt>
        <dd>{delta === null ? 'Нет цены заказа' : (delta > 0 ? '+' : '') + show(delta)}</dd></div>
    </dl>
    {check.issue ? <p role="alert">{check.issue}</p> : check.required &&
      <label class="doc-check"><input type="checkbox" checked={draft.confirmed && draft.reviewed === reviewKey(order, draft)}
        onChange={e => change({ confirmed: e.currentTarget.checked, reviewed: e.currentTarget.checked ? reviewKey(order, draft) : undefined })}/>
        {check.mismatch ? 'Подтверждаю разницу и сумму документа ' + show(bill.total)
          : 'Состав работ и итоговая сумма проверены'}</label>}
  </section>;
}
