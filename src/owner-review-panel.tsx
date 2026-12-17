import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useState } from 'preact/hooks';
import { instantLabel, taskName } from './shift-model';
import { useOwnerData, useResource } from './owner-data';
import type { OwnerOrder } from './owner-model';
import { closingPayrollAmounts, reviewProblem, type ReviewProblem, type ReviewSnapshot } from './owner-review-model';
import { ReviewActions, ReviewJobs } from './owner-review';
import { Price } from './owner-summary';
import { usesSeparateStageBudget, type Payroll } from './order-payroll-model';
import { formatRoundingAdjustment, money } from './pay-model';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

function ClosingPayroll({ model, order }: { model: Payroll; order: OwnerOrder }) {
  if (model.historical) return <p>Расчёт по отдельным работам.</p>;
  if (!model.applicable) return <p>Начисления по заказу не предусмотрены.</p>;
  const amount = (value: number | null | undefined) => value == null ? 'Не определено' : money(value);
  const separateStageBudget = usesSeparateStageBudget(model);
  const { fundKopeks, stageKopeks } = closingPayrollAmounts(model);
  const missingPrices = separateStageBudget && model.missing_prices?.length ? model.missing_prices.map(id => {
    const task = order.tasks.find(task => task.id === id);
    return task ? taskName(task) : 'Работа';
  }) : [];
  return <>
    <dl class="closing-amounts">
      <div><dt>К начислению механикам</dt><dd>{amount(model.total_kopeks)}</dd></div>
      {model.people.map(person => <div class="closing-person" key={person.mechanic_id}>
        <dt>{person.name}</dt><dd>{amount(person.kopeks)}</dd>
      </div>)}
      {separateStageBudget && <>
        <div><dt>Начислено за основные работы</dt><dd>{amount(model.direct_kopeks)}</dd></div>
        {(model.prep_ids.length > 0 || model.heat_ids.length > 0) &&
          <div><dt>Подготовка и загрев</dt><dd>{amount(stageKopeks)}</dd></div>}
        {!!model.rounding_kopeks &&
          <div><dt>Округление до рубля</dt><dd>{formatRoundingAdjustment(model.rounding_kopeks)}</dd></div>}
        <div><dt>Лимит основных работ · 25%</dt><dd>{amount(model.cap_kopeks)}</dd></div>
      </>}
      <div><dt>В премиальный фонд</dt><dd>{amount(fundKopeks)}</dd></div>
      {separateStageBudget && <>
        <div class="closing-person"><dt>Основной взнос · 5%</dt><dd>{amount(model.reserve_kopeks)}</dd></div>
        <div class="closing-person"><dt>Доп прем</dt><dd>{amount(model.additional_kopeks)}</dd></div>
      </>}
    </dl>
    {missingPrices.length > 0 && <p class="notice">Нет цен в прайсе Б/н BYN · {missingPrices.join(', ')}</p>}
    {model.missing_rates?.length > 0 && <p class="notice">Нет ставки · {model.missing_rates.map(p => p.name).join(', ')}</p>}
    {!!model.excess_kopeks && <p class="notice">{separateStageBudget
      ? 'Начисления за основные работы выше лимита на '
      : 'Превышение лимита начислений на '}{money(model.excess_kopeks)}.</p>}
    <p class="field-hint">При закрытии сохраняется расчёт. Выплата учитывается отдельно.</p>
  </>;
}

export function OwnerReviewPanel({ client, order, active, notify, showPrices, online, children }: {
  client: Client; order: OwnerOrder; active: boolean; notify(message: string): void;
  showPrices(): void; online: boolean; children?: ComponentChildren;
}) {
  const store = useOwnerData();
  const orders = useResource(store.orders);
  const [snapshot, setSnapshot] = useState<ReviewSnapshot | null>(null);
  const [problem, setProblem] = useState<ReviewProblem | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Reopen the overview after editing prices or rates with a fresh calculation.
  // A background order change never silently replaces an already inspected version.
  useLayoutEffect(() => {
    if (!active) return;
    const request = new AbortController();
    setSnapshot(null);
    setAcknowledged(false);
    setProblem(null);
    readRpc<ReviewSnapshot>(client, 'garage_review_snapshot', { p_order_id: order.id }, request.signal)
      .then(result => {
        if (request.signal.aborted) return;
        const issue = reviewProblem(order, result);
        if (!issue) setSnapshot(result);
        else {
          setProblem(issue);
          if (issue === 'changed') void store.refreshBoard();
        }
      })
      .catch(() => { if (!request.signal.aborted) setProblem('error'); });
    return () => request.abort();
  }, [client, order.id, active, attempt]);

  const changed = problem === 'changed' || (snapshot && snapshot.order_version !== order.version);
  const blocked = problem || changed || orders.failed;
  const ready = !blocked && snapshot;
  const closure = ready && (!snapshot.requires_acknowledgement || acknowledged)
    ? { token: snapshot.token, acknowledged } : undefined;
  const flow = order.vehicle_workflow;
  const cancelled = order.tasks.filter(t => t.status === 'cancelled');
  return <section class="owner-closure" aria-label="Сверка заказа">
    <div class="closure-work">
      <h3>Выполненные работы</h3>
      <ReviewJobs order={order} rates={ready ? snapshot.financials.tasks : undefined} loadingPrices={!blocked && !ready} />
      {cancelled.length > 0 && <p class="muted">Отменено · {cancelled.map(taskName).join(', ')}</p>}
      {children}
    </div>
    <div class="closure-decision" id="closure-decision" tabIndex={-1}>
    <h3>Сверка заказа</h3>
    {flow?.handed_at && <p class="muted">Передан · {instantLabel(flow.handed_at)}</p>}
    {blocked ? <div role="alert" class="notice">
      <p>{changed ? 'Работы или суммы изменились. Сверьте заказ заново.' : 'Не удалось сверить заказ.'}</p>
      <button class="button button-small" type="button" onClick={async () => {
        await store.refreshBoard();
        setAttempt(n => n + 1);
      }}>Обновить сверку</button>
    </div> : ready ? <>
      <Price value={snapshot.financials} />
      <ClosingPayroll model={snapshot.payroll} order={order} />
      {snapshot.requires_acknowledgement && <>
        <button type="button" class="button button-small" onClick={showPrices}>Проверить цены работ</button>
        <label class="closing-acknowledgement">
        <input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.currentTarget.checked)} />
        Закрыть заказ с неуказанными ценами или ставками
        </label>
      </>}
    </> : <p role="status">Проверяем суммы…</p>}
    {!online && <p class="notice" role="status">Нет сети. Для сверки и закрытия нужно подключение.</p>}
    <ReviewActions order={order} client={client} current={!orders.failed && online}
      verification={{ closure, invalidate: conflict => setProblem(conflict ? 'changed' : 'error') }}
      refresh={message => {
        if (message) { notify(message); store.orderChanged(); }
        else void store.refreshBoard();
      }} />
    </div>
  </section>;
}
