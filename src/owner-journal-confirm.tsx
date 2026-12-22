import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useSyncExternalStore } from 'preact/compat';
import { ArrowRight, Check, History } from 'lucide-preact';
import { paymentChannels, paymentStatuses } from './act-payment-model.js';
import { useOwnerData } from './owner-data';
import { date, money } from './pay-model';
import { formatOrderDay } from './order-calendar';
import { conflictEntry, fetchDetail, inspectChange, journalError } from './owner-journal-data';
import { compareDraft, type Conflict } from './owner-journal-conflict';
import {
  actionLabels,
  asCents,
  display,
  journalKinds,
  monthLabel,
  type Audit,
  type Change,
  type Draft,
  type HistoricData,
  type Preview,
} from './owner-journal-model';
import { Empty, Pair, methods, type Controls } from './owner-journal-ui';

const labels: Record<string, string> = {
  ...paymentStatuses,
  ...paymentChannels,
  ...methods,
  ...journalKinds,
  order: 'За автомобиль',
  works: 'По работам',
  payments: 'Отдельные суммы',
  allocations: 'Распределение',
};
const values: Record<string, string> = {
  amount_kopeks: 'Сумма',
  revenue_kopeks: 'Выручка',
  consumables_kopeks: 'Расходники',
  labor_kopeks: 'Труд',
  rent_kopeks: 'Аренда',
  other_kopeks: 'Прочее',
  tint_kopeks: 'Тонировка',
  result_kopeks: 'Итог визита',
  paid_kopeks: 'Выдано или оплачено',
  total_kopeks: 'Начислено за автомобиль',
  film_kopeks: 'Плёнка',
};
function badge(value: unknown) {
  return typeof value === 'string' ? labels[value] || value : '';
}
function recordText(row: HistoricData) {
  if (!row) return 'Нет записи';
  const lines = [
    row.title,
    row.source,
    row.vehicle,
    row.vin_suffix ? 'VIN …' + row.vin_suffix : null,
    row.work_name,
    row.payee,
    row.number || row.act_number ? 'Акт ' + (row.number || row.act_number) : null,
    row.kind && badge(row.category === 'tax' ? 'tax' : row.kind),
    row.expense_title,
    row.mode && badge(row.mode),
    row.moved_on || row.received_on || row.work_date || row.period_start
      ? formatOrderDay(String(row.moved_on || row.received_on || row.work_date || row.period_start))
      : null,
    row.method && badge(row.method),
    row.channel && paymentChannels[row.channel as keyof typeof paymentChannels],
    row.status && paymentStatuses[row.status as keyof typeof paymentStatuses],
    row.note,
    row.tint_payee,
    row.field && badge(row.field),
    row.rent_title ? 'Доля аренды · ' + row.rent_title : null,
    row.other_title ? 'Доля расхода · ' + row.other_title : null,
  ]
    .filter(x => typeof x === 'string' && x)
    .map(String);
  for (const [key, title] of Object.entries(values)) {
    if (
      key in row &&
      !(key === 'amount_kopeks' && row.kind === 'mechanic_unpaid') &&
      !(key === 'tint_kopeks' && row.tint_assigned === false)
    ) {
      lines.push((key === 'amount_kopeks' ? '' : title + ' · ') + display(row[key], 'Не указано'));
    }
  }
  if ('payments_complete' in row) lines.push(row.payments_complete ? 'Платежи сверены' : 'Нужна сверка платежей');
  if (Array.isArray(row.lines))
    for (const item of row.lines) {
      if (item.number)
        lines.push(
          '№ ' + item.number + ' · ' + display(item.amount_kopeks) + (item.status ? ' · ' + badge(item.status) : '')
        );
      else if (row.mode === 'works') lines.push(item.name + ' · ' + display(item.amount_kopeks, 'Не указано'));
    }
  if (Array.isArray(row.shares)) for (const share of row.shares) lines.push(share.name + ' · ' + display(share.kopeks));
  if (row.voided_at || row.cancelled) lines.push('Отменено');
  return lines.join(' · ') || 'Нет данных';
}
function ChangeCard({ label, entry }: { label: string; entry: HistoricData }) {
  const source = entry?.reference as HistoricData;
  const calculation = entry && 'revenue_kopeks' in entry;
  return (
    <div class="jr-change">
      <span>{label}</span>
      <div>
        {calculation ? (
          <div class="jr-calculation">
            {typeof entry.vehicle === 'string' && <b>{entry.vehicle}</b>}
            {typeof entry.work_date === 'string' && <Pair label="Дата работ">{formatOrderDay(entry.work_date)}</Pair>}
            {Object.entries(values)
              .filter(([key]) => key in entry && (key !== 'tint_kopeks' || entry.tint_assigned))
              .map(([key, title]) => (
                <Pair key={key} label={title} strong={key === 'result_kopeks'}>
                  {display(entry[key], 'Не указано')}
                </Pair>
              ))}
            {typeof entry.rent_title === 'string' && <p>Доля аренды · {entry.rent_title}</p>}
            {typeof entry.other_title === 'string' && <p>Доля расхода · {entry.other_title}</p>}
          </div>
        ) : (
          <p>{recordText(entry)}</p>
        )}
        {entry && 'reference' in entry && (
          <p class="jr-note">Источник · {source ? recordText(source) : 'Предыдущая сверка не сохранена'}</p>
        )}
      </div>
    </div>
  );
}
function balance(value: string | null) {
  const num = asCents(value);
  return num != null && num < 0n ? 'переплата ' + money(-num) : display(num, 'нет отметки');
}
export function Changes({ preview, action }: { preview: Preview; action: Draft['action'] }) {
  const effect = preview.impact;
  return (
    <section class="jr-changes">
      <h3>Проверьте изменения</h3>
      <ChangeCard label="Было" entry={preview.before} />
      {preview.after ? (
        <ChangeCard label="Станет" entry={preview.after} />
      ) : (
        <p class="jr-warning">Запись будет отменена. История сохранится.</p>
      )}
      {!!effect.money_by_period.length && (
        <div class="jr-paper">
          {effect.money_by_period.map(m => (
            <div key={m.period_start}>
              <h4>Движение денег · {monthLabel(m.period_start)}</h4>
              <Pair label="Изменение денег">
                {display(m.net_before_kopeks)} → {display(m.net_after_kopeks)}
              </Pair>
            </div>
          ))}
          {effect.balances?.map((b, i) => (
            <div class="jr-effect" key={i}>
              <b>
                {b.name} · {b.vehicle} · {monthLabel(b.period_start)}
              </b>
              <Pair label="Начислено">{display(b.accrued)}</Pair>
              <Pair label="Остаток">
                {balance(b.prior)} → {balance(b.next)}
              </Pair>
            </div>
          ))}
        </div>
      )}
      {effect.act_changes.map((a, i) => (
        <Pair key={i} label={'Акт № ' + String(a.before?.number || a.after?.number || '—')}>
          {badge(a.before?.status)} → {badge(a.after?.status)}
        </Pair>
      ))}
      {effect.expenses.map((e, i) => (
        <Pair key={i} label={String(e.after?.title || e.before?.title)}>
          {display(e.before?.paid_kopeks)} → {display(e.after?.paid_kopeks)}
        </Pair>
      ))}
      {effect.work_by_period?.map(({ before, after }) => (
        <div class="jr-paper" key={after.period_start}>
          <h4>Результат работ · {monthLabel(after.period_start)}</h4>
          <Pair label="Итог месяца">
            {display(before.result_kopeks, 'Неполные данные')} → {display(after.result_kopeks, 'Неполные данные')}
          </Pair>
          {(before.visit_count !== after.visit_count || before.known_count !== after.known_count) && (
            <Pair label="Рассчитано визитов">
              {before.known_count} из {before.visit_count} → {after.known_count} из {after.visit_count}
            </Pair>
          )}
          {after.result_kopeks === null && (
            <Pair label={'Известно по заказам · ' + after.known_count + ' из ' + after.visit_count}>
              {display(after.known_kopeks)}
            </Pair>
          )}
          {(after.allocated_kopeks !== '0' || before.allocated_kopeks !== '0') && (
            <Pair label="Из общих затрат уже в заказах">
              {display(before.allocated_kopeks)} → {display(after.allocated_kopeks)}
            </Pair>
          )}
        </div>
      ))}
      {action === 'act_mark' && (
        <p class="jr-note">Отметка не создаёт поступления. Сумма выданного акта не меняется.</p>
      )}
      {action.startsWith('expense_') && <p class="jr-note">Изменится начисление за период. Платежи сохраняются.</p>}
      {['payroll_save', 'legacy_pay', 'custom_pay', 'film_save'].includes(action) && (
        <p class="jr-note">Касса и выданный акт не меняются. Сохранённый результат заказа можно сверить отдельно.</p>
      )}
      {action === 'result_save' && <p class="jr-note">Изменится только результат работ. Выплаты и акт сохранятся.</p>}
      {action.startsWith('bank_') && (
        <p class="jr-note">Проверены все акты банковского платежа. Он учитывается в кассе один раз.</p>
      )}
    </section>
  );
}
export function SubmissionNotice({ reset }: { reset?(): void }) {
  const cmd = useOwnerData().journalSubmission;
  const state = useSyncExternalStore(cmd.subscribe, cmd.get);
  if (!state || state.status === 'saved') return null;
  if (state.status === 'sending') return <p role="status">Ожидаем подтверждения…</p>;
  return (
    <section class="jr-error" role="alert">
      {state.status === 'unknown' ? (
        <>
          <p>Операция пока не подтверждена. Повтор будет отправлен с тем же номером запроса.</p>
          <p>
            {actionLabels[state.input.p_action]} · {recordText(state.preview.after || state.preview.before)}
          </p>
          <button type="button" class="button" onClick={() => cmd.retry()}>
            Повторить отправку
          </button>
        </>
      ) : (
        <>
          <p>{state.error}</p>
          <button
            type="button"
            class="button"
            onClick={() => {
              cmd.clear();
              reset?.();
            }}
          >
            {reset ? 'К черновику' : 'Закрыть'}
          </button>
        </>
      )}
    </section>
  );
}

export function ReviewChange({
  ctrl,
  children,
}: {
  ctrl: Controls;
  children: (review: (draft: Draft) => void) => ComponentChildren;
}) {
  const cmd = useOwnerData().journalSubmission;
  const state = useSyncExternalStore(cmd.subscribe, cmd.get);
  const [reason, setReason] = useState('');
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<{ draft: Draft; view: Preview }>();
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState<Conflict>();
  const abort = useRef<AbortController>();
  const focus = useRef<HTMLElement>(null);
  const guard = useRef(false);
  const compared = useRef<string>();
  useEffect(() => () => abort.current?.abort(), []);
  useLayoutEffect(() => {
    // Focus the comparison before paint. A deferred focus can interrupt the
    // first keystroke in the reason field when switching windows on WebKit.
    const target = focus.current;
    if (
      target &&
      (checked || error || conflict || state?.status === 'rejected') &&
      !target.contains(document.activeElement)
    )
      target.focus();
  }, [checked, error, conflict, state?.status]);
  useEffect(() => {
    if (
      state?.status !== 'rejected' ||
      state.code !== '40001' ||
      state.input.p_request_id === compared.current ||
      !checked
    )
      return;
    compared.current = state.input.p_request_id;
    cmd.clear();
    void compare(checked.draft, state.current || null, checked.view.after);
  }, [state, checked]);
  async function compare(draft: Draft, latest: HistoricData, proposed: HistoricData) {
    const ctl = new AbortController();
    abort.current = ctl;
    setChecking(true);
    setError('');
    setChecked(undefined);
    ctrl.refresh();
    try {
      const current = await compareDraft(ctrl.client, ctrl.month, draft, ctl.signal, latest, proposed);
      if (!ctl.signal.aborted) setConflict(current);
    } catch (error) {
      if (ctl.signal.aborted) return;
      if ((error as { code?: string })?.code === '42501') {
        ctrl.close();
        ctrl.refresh();
        return;
      }
      setConflict({ draft, current: latest, proposed: proposed || draft.payload });
      setError(journalError(error));
    } finally {
      if (!ctl.signal.aborted) setChecking(false);
    }
  }
  async function review(draft: Draft) {
    if (!ctrl.online || guard.current || cmd.get()) return;
    setError('');
    setConflict(undefined);
    guard.current = true;
    setChecking(true);
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const view = await inspectChange(ctrl.client, draft, ctl.signal);
      if (!ctl.signal.aborted) setChecked({ draft, view });
    } catch (reason) {
      if (ctl.signal.aborted) return;
      const code = (reason as { code?: string }).code;
      if (code === '40001') await compare(draft, conflictEntry(reason), null);
      else if (code === '42501') {
        ctrl.close();
        ctrl.refresh();
      } else setError(journalError(reason));
    } finally {
      if (!ctl.signal.aborted) {
        guard.current = false;
        setChecking(false);
      }
    }
  }
  function reset() {
    setChecked(undefined);
    setError('');
    setConflict(undefined);
  }
  const disabled = !!state || !ctrl.online || checking;
  return (
    <>
      <fieldset hidden={!!checked || !!conflict} disabled={disabled || !!checked || !!conflict} class="jr-edit-fields">
        {children(draft => void review(draft))}
      </fieldset>
      {checking && <p role="status">Проверяем данные…</p>}
      <section ref={focus} tabIndex={-1} class="jr-checkpoint">
        {error && (
          <p role="alert" class="jr-error">
            {error}
          </p>
        )}
        {conflict && (
          <div class="jr-changes">
            <p role="alert" class="jr-warning">
              Данные изменились в другом окне. Ваш черновик сохранён в этой форме.
            </p>
            <ChangeCard label="Текущая запись" entry={conflict.current} />
            <ChangeCard label="Ваш черновик" entry={conflict.proposed} />
            {conflict.terms && (
              <div class="jr-paper">
                <h4>Ставки изменились</h4>
                <Pair label={conflict.draft.payload.custom ? 'Плёнка для кастомного заказа' : 'Плёнка Geely'}>
                  {display(conflict.terms.film, 'Ставка не задана')}
                </Pair>
                {'tint' in conflict.terms && (
                  <Pair label={'Тонировка · ' + (conflict.terms.contractor || 'нет исполнителя')}>
                    {display(conflict.terms.tint, 'Ставка не задана')}
                  </Pair>
                )}
                <p class="jr-note">
                  Можно оставить свою стоимость плёнки. При новом назначении тонировки используем актуальную ставку
                  исполнителя.
                </p>
              </div>
            )}
            {conflict.source && (
              <>
                <ChangeCard label="Сейчас в источнике" entry={conflict.source} />
                <p>
                  Источник изменился. Можно сверить свои значения или подставить известные суммы. Новая сверка потребует
                  подтверждения.
                </p>
              </>
            )}
            {!conflict.next && <p>Проверьте основание и участников. Для другого состава откройте запись заново.</p>}
            <div class="jr-buttons">
              <button type="button" class="button" onClick={reset}>
                К черновику
              </button>
              {conflict.next && (
                <button
                  type="button"
                  class="button button-primary"
                  disabled={disabled}
                  onClick={() => void review(conflict.next!)}
                >
                  {conflict.source || conflict.terms ? 'Сверить мои значения' : 'Сверить заново'}
                </button>
              )}
              {conflict.withSource && (
                <button
                  type="button"
                  class="button"
                  disabled={disabled}
                  onClick={() => void review(conflict.withSource!)}
                >
                  Подставить суммы источника
                </button>
              )}
              {conflict.withFilmRate && (
                <button
                  type="button"
                  class="button"
                  disabled={disabled}
                  onClick={() => void review(conflict.withFilmRate!)}
                >
                  Подставить новую ставку плёнки
                </button>
              )}
            </div>
          </div>
        )}
        <SubmissionNotice reset={reset} />
        {checked && (
          <>
            <Changes preview={checked.view} action={checked.draft.action} />
            <form
              class="jr-form"
              onSubmit={event => {
                event.preventDefault();
                if (!disabled && (!checked.view.reason_required || reason.trim()))
                  cmd.submit(checked.draft, checked.view, reason);
              }}
            >
              <label>
                {checked.view.reason_required ? 'Причина исправления' : 'Основание (необязательно)'}
                <textarea
                  maxLength={240}
                  value={reason}
                  required={checked.view.reason_required}
                  disabled={disabled}
                  onInput={e => setReason(e.currentTarget.value)}
                />
              </label>
              <div class="jr-buttons">
                <button type="button" class="button" onClick={reset} disabled={!!state}>
                  К черновику
                </button>
                <button
                  type="submit"
                  class="button button-primary"
                  disabled={disabled || (checked.view.reason_required && !reason.trim())}
                >
                  <Check size={17} aria-hidden="true" />
                  Подтвердить
                </button>
              </div>
            </form>
          </>
        )}
      </section>
      {!ctrl.online && <p class="jr-error">Нет сети. Для отправки требуется подключение.</p>}
    </>
  );
}

export function JournalHistory({ ctrl, id }: { ctrl: Controls; id?: string }) {
  const [rows, setRows] = useState<Change[]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    setBusy(true);
    setError('');
    void fetchDetail<Audit>(
      ctrl.client,
      ctrl.month,
      'history',
      request.signal,
      id,
      false,
      page ? rows.at(-1) : undefined
    )
      .then(data => {
        if (!Array.isArray(data?.changes)) throw new Error();
        if (request.signal.aborted) return;
        setRows(old => (page ? [...old, ...data.changes] : data.changes));
        setMore(data.more);
      })
      .catch(e => {
        if (!request.signal.aborted) setError(journalError(e));
      })
      .finally(() => {
        if (!request.signal.aborted) setBusy(false);
      });
    return () => request.abort();
  }, [ctrl.client, ctrl.month, id, page]);
  return (
    <>
      <p class="jr-note">{id ? 'Для выбранной записи' : 'Все даты'} · Изменения в финансовом журнале</p>
      {!rows.length && !busy && !error && <Empty>Правок пока нет.</Empty>}
      {rows.map(item => (
        <article class="jr-history" key={item.id}>
          <h3>
            <History size={16} aria-hidden="true" />
            {actionLabels[item.action as keyof typeof actionLabels] || 'Изменение'}
          </h3>
          <p class="jr-note">
            {item.actor || 'Владелец'} · {date(item.occurred_at)}
          </p>
          {item.before_data && <ChangeCard label="Было" entry={item.before_data} />}
          <ChangeCard label="Стало" entry={item.after_data} />
          {item.reason && (
            <p>
              <b>Основание</b> · {item.reason}
            </p>
          )}
        </article>
      ))}
      {busy && <p role="status">Загружаем историю…</p>}
      {error && <p role="alert">{error}</p>}
      {(more || error) && (
        <button class="button" type="button" disabled={busy} onClick={() => setPage(n => n + 1)}>
          {error ? 'Повторить' : 'Показать ещё'}
          <ArrowRight size={17} aria-hidden="true" />
        </button>
      )}
    </>
  );
}
