import { useState } from 'preact/hooks';
import { ChevronRight, Plus } from 'lucide-preact';
import { formatOrderDay } from './order-calendar';
import { money } from './pay-model';
import { display, monthlyResult, monthLabel, subtotal, visitKey, visitName, type Journal } from './owner-journal-model';
import { LinkRow, Pair, useRead, type Controls } from './owner-journal-ui';
import type { ResultChoice, ResultTerms } from './owner-order-results-model';
import { TermsEditor } from './owner-order-results';
import { maskedVin } from './dashboard-order-table';

function OrderPicker({ ctrl }: { ctrl: Controls }) {
  const [query, setQuery] = useState('');
  const { pending, data } = useRead<ResultChoice[]>(ctrl.client, 'garage_order_result_choices', {
    p_query: query.trim(),
  });
  return (
    <section class="jr-lookup">
      <label>
        Найти заказ для расчёта
        <input
          type="search"
          value={query}
          maxLength={120}
          placeholder="Автомобиль или VIN"
          onInput={e => setQuery(e.currentTarget.value)}
        />
      </label>
      {pending}
      {data?.length === 0 && <p>Заказы не найдены.</p>}
      {data?.map(item => (
        <LinkRow key={visitKey(item)} action={() => ctrl.open({ kind: 'visit', visit: item })}>
          <b>{item.vehicle}</b> {maskedVin(item.vin || '')} · {formatOrderDay(item.order_date)}
          {item.custom ? ' · Кастомный' : ''}
          {item.archived ? ' · В архиве' : ''}
        </LinkRow>
      ))}
    </section>
  );
}
function Rates({ ctrl }: { ctrl: Controls }) {
  const [saved, setSaved] = useState<ResultTerms>();
  const [attempt, setAttempt] = useState(0);
  const { pending, data } = useRead<ResultTerms>(ctrl.client, 'garage_order_result_terms', {}, false, attempt);
  if (!data) return <>{pending}</>;
  return (
    <TermsEditor
      client={ctrl.client}
      terms={saved && saved.version > data.version ? saved : data}
      saved={setSaved}
      refresh={() => setAttempt(n => n + 1)}
    />
  );
}

export function JournalResults({ ctrl, data }: { ctrl: Controls; data: Journal }) {
  const [choose, setChoose] = useState(false);
  const summary = monthlyResult(data);
  const fields = [
    ['revenue_kopeks', 'Выручка'],
    ['consumables_kopeks', 'Плёнка и расходники'],
    ['labor_kopeks', 'Начисления за работу'],
    ['tint_kopeks', 'Отдельно за тонировку'],
    ['rent_kopeks', 'Аренда по заказам'],
    ['other_kopeks', 'Прочие расходы заказов'],
  ] as const;
  return (
    <>
      <div class="jr-sub">
        <h3>{monthLabel(ctrl.month)}</h3>
        <button type="button" class="button button-small" aria-expanded={choose} onClick={() => setChoose(v => !v)}>
          <Plus size={16} />К расчёту
        </button>
      </div>
      {choose && <OrderPicker ctrl={ctrl} />}
      <div class="jr-paper">
        {fields.map(([id, label]) => {
          const values = subtotal(data.results.map(row => (id === 'tint_kopeks' && !row.tint_assigned ? 0 : row[id])));
          return (
            <Pair key={id} label={label}>
              {values.count && values.known ? money(values.value) : '—'}
              {values.missing > 0 && <small> · неполно</small>}
            </Pair>
          );
        })}
        <Pair label={'Известно · ' + summary.entries.known + ' из ' + (summary.entries.count + data.pending.length)}>
          {summary.entries.known ? money(summary.entries.value) : '—'}
        </Pair>
        <Pair label="Общие расходы за месяц">{display(summary.overhead.complete, 'Неполные данные')}</Pair>
        {summary.overhead.missing > 0 && (
          <Pair label={'Не указано · ' + summary.overhead.missing}>Известно {money(summary.overhead.value)}</Pair>
        )}
        {summary.assigned.value > 0n && (
          <>
            <Pair label="Уже учтено в заказах">{money(summary.assigned.value)}</Pair>
            <Pair label="Вычитается дополнительно">
              {summary.overhead.missing ? 'Неполные данные' : money(summary.additional)}
            </Pair>
          </>
        )}
        <Pair label="Результат месяца" strong>
          {display(summary.result, 'Неполные данные')}
        </Pair>
      </div>
      <p class="jr-note">
        Результаты за дату работ и общие затраты периода. Фактические платежи учитываются в движении денег.
      </p>
      <LinkRow action={() => ctrl.open({ kind: 'expenses' })}>Общие затраты и налоги</LinkRow>
      {data.pending.length > 0 && (
        <>
          <h3>Закрыты без расчёта · {data.pending.length}</h3>
          <p class="jr-note">Месяц работ уточняется при сохранении расчёта.</p>
          {data.pending.map(row => (
            <LinkRow
              key={visitKey(row)}
              action={() => ctrl.open({ kind: 'visit', visit: row })}
              value={formatOrderDay(row.closed_on)}
            >
              {visitName(row)}
            </LinkRow>
          ))}
        </>
      )}
      <h3>Сохранённые расчёты · {data.results.length}</h3>
      {data.results.map(row => (
        <button
          type="button"
          class="jr-record"
          key={visitKey(row)}
          onClick={() => ctrl.open({ kind: 'visit', visit: row })}
        >
          <span>
            <b>{visitName(row)}</b>
            <small>
              {formatOrderDay(row.work_date)}
              {row.archived ? ' · В архиве' : ''}
            </small>
          </span>
          <b>{display(row.result_kopeks, 'Не рассчитан')}</b>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      ))}
      <Rates ctrl={ctrl} />
    </>
  );
}
