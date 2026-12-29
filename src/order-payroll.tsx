import { ArrowUpRight, Pencil } from 'lucide-preact';
import { ExecutorMarker } from './executor-marker';
import { scopedReport } from './owner-order-frame';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { dayLabel, instantLabel, stageLabel, taskName, type GarageClient } from './shift-model';
import { decimal, formatRoundingAdjustment, hundredths, money } from './pay-model';
import { errorText, isConflict, read, type Mutate, type OwnerOrder, type Staff } from './owner-model';
import { MechanicRates } from './mechanic-rates';
import { payrollFund, previewExcessKopeks, usesSeparateStageBudget, type Amount, type Payroll, type StageShare } from './order-payroll-model';
import './order-payroll.css';

interface SaveArgs {
  p_prep_ids: string[]; p_heat_ids: string[]; p_amounts: { mechanic_id: string; kopeks: number }[];
  p_reserve_kopeks: Amount; p_additional_kopeks: Amount;
}
const fmt = (value: Amount | undefined) => value == null ? 'Уточняется' : money(value);
function savedInputs(model: Payroll): SaveArgs {
  return { p_prep_ids: model.prep_ids, p_heat_ids: model.heat_ids,
    p_reserve_kopeks: model.override_reserve_kopeks, p_additional_kopeks: model.override_additional_kopeks,
    p_amounts: model.people.flatMap(p => p.override_kopeks == null ? [] : [{ mechanic_id: p.mechanic_id, kopeks: p.override_kopeks }]) };
}
function retainedOverrides(lines: Payroll['lines'], inputs: SaveArgs) {
  const participants = new Set([...inputs.p_prep_ids, ...inputs.p_heat_ids,
    ...lines.flatMap(line => (line.manual_shares ?? line.people).map(p => p.mechanic_id))]);
  return inputs.p_amounts.filter(p => participants.has(p.mechanic_id));
}
function RoleField({ name, ids, change, roster, disabled }: { disabled: boolean; name: string; ids: string[]; change(ids: string[]): void; roster: Staff[] }) {
  return <fieldset class="payroll-role" disabled={disabled}><legend>{name} · 3%</legend>
    {ids.length ? <button type="button" class="button" onClick={() => change([])}>Снять отметки</button> : <small>Исполнитель не назначен</small>}
    {roster.map(p => <label key={p.id}><input type="checkbox" checked={ids.includes(p.id)} onChange={e =>
      change(e.currentTarget.checked ? [...ids, p.id] : ids.filter(id => id !== p.id))} />{p.name}</label>)}
  </fieldset>;
}
interface Props { client: GarageClient; order: OwnerOrder; mutate: Mutate; staff: Staff[] }
interface Editor { token: string; inputs: SaveArgs; key: string; label: string; text: string }

function Calculation({ order, client, mutate, staff }: Props) {
  const [model, setModel] = useState<Payroll | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  const mounted = useRef(false);
  const sending = useRef(false);
  const amountInput = useRef<HTMLInputElement>(null);
  const amountButton = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (editor && editor.key !== 'roles') {
      amountInput.current?.focus();
      amountInput.current?.select();
    } else if (!editor && amountButton.current) {
      amountButton.current.focus({ preventScroll: true });
      amountButton.current = null;
    }
  }, [editor?.key]);
  const refresh = () => setReload(n => n + 1);
  useEffect(() => {
    mounted.current = true;
    const update = (event: Event) => { if ((event as CustomEvent).detail === order.id) refresh(); };
    window.addEventListener('garage-order-finance-updated', update);
    return () => { mounted.current = false; window.removeEventListener('garage-order-finance-updated', update); };
  }, [order.id]);
  useEffect(() => {
    const call = ++generation.current;
    setLoading(true);
    setFailed(false);
    read<Payroll>(client, 'garage_order_payroll', { p_order_id: order.id }).then(next => {
      if (typeof next?.applicable !== 'boolean') throw new Error();
      if (mounted.current && generation.current === call) setModel(next);
    }).catch(() => { if (mounted.current && generation.current === call) setFailed(true); })
      .finally(() => { if (mounted.current && generation.current === call) setLoading(false); });
  }, [client, order, reload]);
  function begin(key: string, label = '', value?: Amount) {
    if (!model) return;
    setMessage('');
    setEditor({ key, label, token: model.token, inputs: savedInputs(model), text: value == null ? '' : decimal(value) });
  }
  function closeEditor() {
    setEditor(null);
    setMessage('');
  }
  async function save(automatic = false) {
    if (!editor || !model || model.token !== editor.token || failed || loading || sending.current) return;
    const args = { ...editor.inputs };
    if (editor.key === 'roles') {
      args.p_amounts = retainedOverrides(model.lines, args);
    } else {
      const parsed = hundredths(editor.text);
      if (!automatic && parsed == null) return;
      const next = automatic ? null : parsed;
      if (editor.key === 'reserve') args.p_reserve_kopeks = next;
      else if (editor.key === 'additional') args.p_additional_kopeks = next;
      else {
        args.p_amounts = args.p_amounts.filter(row => row.mechanic_id !== editor.key);
        if (next !== null) args.p_amounts.push({ mechanic_id: editor.key, kopeks: next });
      }
    }
    sending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const next = await mutate<Payroll>('garage_save_order_payroll', { p_order_id: order.id, p_expected_token: editor.token, ...args });
      if (mounted.current) {
        generation.current++;
        setModel(next); setLoading(false); setFailed(false); setEditor(null); setMessage('Расчёт сохранён.');
      }
    } catch (err) {
      if (mounted.current) {
        setMessage(errorText(err));
        if (isConflict(err)) refresh();
      }
    } finally { sending.current = false; if (mounted.current) setBusy(false); }
  }
  if (failed && !model) return <p role="alert">Не удалось загрузить расчёт. <button type="button" class="button" onClick={refresh}>Повторить</button></p>;
  if (!model) return <p role="status">Загружаем расчёт…</p>;
  if (model.historical || !model.applicable) return <>
    {model.historical ? <p>Для этого заказа сохранён прежний порядок оплаты. <a href="#pay">Распределение по работам</a></p>
      : <p>Для этого заказа расчёт по ставкам не применяется.</p>}
    {order.status === 'closed' && <a class="visit-text-action" href={scopedReport(order.id)}>Открыть отчёт <ArrowUpRight size={15} aria-hidden="true" /></a>}
  </>;
  const missingEditorPerson = editor && !['roles', 'reserve', 'additional'].includes(editor.key) &&
    !model.people.some(person => person.mechanic_id === editor.key) ? editor : null;
  const stale = !!editor && (editor.token !== model.token || Boolean(missingEditorPerson));
  const editable = !busy && !loading && !failed && !stale;
  const roster = new Map(staff.map(p => [p.id, p]));
  for (const p of model.people) if (!roster.has(p.mechanic_id)) roster.set(p.mechanic_id, { id: p.mechanic_id, name: p.name });
  const wrappingSteps = model.wrapping_steps ?? order.tasks.some(task =>
    task.status !== 'cancelled' && Boolean(task.work_code) && task.work_code !== 'W19');
  const savedSteps = model.prep_ids.length > 0 || model.heat_ids.length > 0;
  const separateStageBudget = usesSeparateStageBudget(model);
  const names = (ids: string[]) => ids.map(id => roster.get(id)?.name || 'Прежний исполнитель').join(', ') || 'Исполнитель не назначен';
  const service = (id: string) => { const task = order.tasks.find(t => t.id === id); return task ? taskName(task) : 'Работа'; };
  const amount = editor ? hundredths(editor.text) : null;
  const pendingExcess = previewExcessKopeks(model, editor?.key, amount);
  const fund = payrollFund(model);

  function stageBreakdown(shares: StageShare[]) {
    return <dl class="payroll-amounts">{shares.map(share =>
      <div key={share.task_id + share.stage + share.mechanic_id}>
        <dt>{service(share.task_id)} · {stageLabel[share.stage]} · {names([share.mechanic_id])}</dt>
        <dd>{fmt(share.kopeks)}</dd>
      </div>)}</dl>;
  }

  function row(label: string, key: string, current: Amount, auto: Amount, override: Amount, note?: string, worker?: Payroll['people'][number]) {
    const active = editor?.key === key;
    return <div key={key} class={'payroll-amount-row' + (active ? ' is-editing' : '')}>
      <dt>{worker ? <ExecutorMarker name={label} id={worker.mechanic_id} /> : label}</dt><dd>
      {worker && separateStageBudget && !active && <div class="payroll-split-amounts">
        <span><span class="sr-only">Основные работы · </span>{fmt(worker.direct_kopeks)}</span>
        <span><span class="sr-only">Этапы · </span>{fmt(worker.stage_kopeks)}</span>
        <span><span class="sr-only">Округление до рубля · </span>{worker.rounding_kopeks == null ? '—' : formatRoundingAdjustment(worker.rounding_kopeks)}</span>
      </div>}
      <button class="money-row-value" type="button" hidden={active} disabled={!!editor || !editable}
        aria-label={'Изменить сумму · ' + label}
        onClick={event => { amountButton.current = event.currentTarget; begin(key, label, current); }}>{fmt(current)}<Pencil size={14} aria-hidden="true" /></button>
      {active && <form class="money-row-form" onSubmit={event => { event.preventDefault(); void save(); }} onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!sending.current) closeEditor();
        }
      }}>
        <fieldset disabled={busy}>
          <div class="money-row-controls">
            <input ref={amountInput} aria-label={label + ', BYN'} type="text" inputMode="decimal" required
              autoComplete="off" value={editor.text} onInput={e => setEditor({ ...editor, text: e.currentTarget.value })} />
            <button type="submit" class="button button-primary" aria-label="Сохранить расчёт" disabled={!editable || amount == null}>Сохранить</button>
            <button type="button" class="button" onClick={closeEditor}>Отмена</button>
            <button type="button" class="button" disabled={!editable} onClick={() => void save(true)}>По расчёту</button>
          </div>
        </fieldset>
        <p class="field-hint">Было {fmt(current)}{amount != null && <> · Станет {fmt(amount)}</>}</p>
        {pendingExcess !== null && pendingExcess > 0 && <p class="notice">{separateStageBudget
          ? 'После сохранения начисления за основные работы превысят лимит на '
          : 'После сохранения начисления превысят потолок на '}{money(pendingExcess)}.</p>}
        {stale && <p role="alert">Расчёт изменился. Проверьте актуальные суммы и откройте правку заново.</p>}
        {message && <p role="status">{message}</p>}
      </form>}
      {override != null && <small>Вручную · расчёт {fmt(auto)}</small>}
      {note && <small class={worker && separateStageBudget ? 'sr-only' : undefined}>{note}</small>}
    </dd></div>;
  }
  return <div class="payroll-calculation">
    {order.wrapping_needs_review && <p class="notice">Проверьте прежние отметки подготовки и загрева. Состав работ или исполнителей не удалось определить однозначно.</p>}
    {failed && <p role="alert">Не удалось обновить расчёт. <button type="button" class="button" onClick={refresh}>Повторить</button></p>}
    {(!model.closed || model.missing_prices?.length || model.missing_rates.length) ? <p class="muted">Предварительный расчёт по выполненным работам.</p> : null}
    {!!model.pending_stage_shares?.length && <details open>
      <summary>Отмеченные этапы до окончания оклейки</summary>
      {stageBreakdown(model.pending_stage_shares)}
      <p class="field-hint">Эти доли войдут в начисление после выполнения оклейки соответствующих деталей.</p>
    </details>}
    {model.missing_prices?.length ? <p class="notice">Для расчёта нужны цены работ: {model.missing_prices.map(service).join(', ')}.</p> : null}
    {model.missing_rates.length > 0 && <p class="notice">Укажите ставки на дату работы: {model.missing_rates.map(r => r.name + ' · ' + dayLabel(r.work_date)).join(', ')}.</p>}
    <div class="owner-visit-split">
    <div class="owner-visit-main">
      <div class="payroll-people">
        <div class={'payroll-person-columns' + (separateStageBudget ? ' with-stages' : '')} aria-hidden="true">
          <span>Исполнитель</span>{separateStageBudget && <><span>Работы</span><span>Этапы</span><span>Округление</span></>}
          <span>Итого</span>
        </div>
        <dl class={'payroll-amounts' + (separateStageBudget ? ' with-stages' : '')}>
      {model.people.map(p => {
        const breakdown = [];
        if (separateStageBudget && p.stage_kopeks != null && p.stage_kopeks > 0)
          breakdown.push('Основные работы · ' + fmt(p.direct_kopeks) + ', этапы · ' + money(p.stage_kopeks));
        if (separateStageBudget && p.rounding_kopeks)
          breakdown.push('округление до рубля · ' + formatRoundingAdjustment(p.rounding_kopeks));
        return row(p.name, p.mechanic_id, p.kopeks, p.automatic_kopeks, p.override_kopeks, breakdown.join(', '), p);
      })}
      {missingEditorPerson && row(missingEditorPerson.label, missingEditorPerson.key, null, null, null)}
      {separateStageBudget && !!model.rounding_kopeks &&
        <div><dt>Округление до рубля</dt><dd>{formatRoundingAdjustment(model.rounding_kopeks)}</dd></div>}
      <div class="payroll-people-total"><dt>Всего исполнителям</dt><dd>{fmt(model.total_kopeks)}</dd></div>
        </dl>
      </div>
    {(model.excess_kopeks ?? 0) > 0 && <p class="notice">{separateStageBudget
      ? 'Начисления за основные работы выше лимита на '
      : 'Начисления выше потолка на '}{fmt(model.excess_kopeks)}.</p>}
    {(wrappingSteps || savedSteps) && <>
      <dl class="payroll-roles" aria-label="Внутренние этапы оклейки">
        <div><dt>Подготовка</dt><dd>{names(model.prep_ids)}</dd></div>
        <div><dt>Загрев</dt><dd>{names(model.heat_ids)}</dd></div>
      </dl>
      {!editor && !model.confirmed_wrapping_steps && <button type="button" class="button" disabled={!editable}
        onClick={() => begin('roles')}>Выбрать исполнителей подготовки и загрева</button>}
    </>}
    {!!model.stage_shares?.length && <section class="payroll-stage-shares" aria-label="Начисления за этапы по деталям">
      <div class="order-scope-heading"><h3>Этапы оклейки</h3><span class="muted">По 3% за этап</span></div>
      <div class="order-table-frame">
        <table class="visit-work-prices">
          <thead><tr><th scope="col">Работа</th><th scope="col">Подготовка</th><th scope="col">Загрев</th></tr></thead>
          <tbody>{[...new Set(model.stage_shares.map(share => share.task_id))].map(taskId => <tr key={taskId}>
            <th scope="row">{service(taskId)}</th>
            {(['prep', 'heat'] as const).map(stage => {
              const shares = model.stage_shares!.filter(share => share.task_id === taskId && share.stage === stage);
              return <td key={stage}>{shares.length ? shares.map(share => <span key={share.mechanic_id}>
                {names([share.mechanic_id])} · {fmt(share.kopeks)}
              </span>) : '—'}</td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>
      <p class="field-hint">Доли до итогового округления и ручных корректировок.</p>
    </section>}
    {editor?.key === 'roles' && <form class="payroll-editor" onSubmit={e => { e.preventDefault(); void save(); }}>
      <div class="payroll-role-grid">{(['p_prep_ids', 'p_heat_ids'] as const).map(field =>
        <RoleField key={field} name={field === 'p_prep_ids' ? 'Подготовка' : 'Загрев'} ids={editor.inputs[field]} roster={[...roster.values()]} disabled={busy}
          change={ids => setEditor({ ...editor, inputs: { ...editor.inputs, [field]: ids } })} />)}</div>
      {retainedOverrides(model.lines, editor.inputs).length < editor.inputs.p_amounts.length && <p class="notice">После снятия исполнителя его сумма исчезнет из расчёта.</p>}
      {stale && <p role="alert">Расчёт изменился. Проверьте актуальные суммы и откройте правку заново.</p>}
      <div class="button-row">
        <button class="button button-primary" type="submit" disabled={!editable}>Сохранить расчёт</button>
        <button class="button" type="button" disabled={busy} onClick={closeEditor}>Отмена</button>
      </div>
    </form>}
    {model.lines.length > 0 && <details><summary>Работы и ставки на дату выполнения</summary>
      <ul>{model.lines.map(line => <li key={line.task_id}><strong>{service(line.task_id)}</strong> · {dayLabel(line.work_date)} · {line.rate_basis_kopeks === undefined
        ? <>{separateStageBudget && '«Цена» '}{fmt(line.basis_kopeks)}</>
        : <>База ставки {fmt(line.rate_basis_kopeks)} · Внутренняя цена {fmt(line.basis_kopeks)}</>}
        <p>{separateStageBudget && line.manual_shares != null
          ? 'Ручное распределение' + (line.manual_shares.length ? ' · ' + line.manual_shares.map(p =>
            (p.name || names([p.mechanic_id])) + (p.kopeks == null ? '' : ' · ' + money(p.kopeks))).join(', ') : '')
          : line.people.map(p => p.name + (p.fixed_kopeks != null ? ' · вручную'
            : p.rate_bp == null ? ' · ставка не задана' : ' · ' + (p.rate_bp / 100).toLocaleString('ru-RU') + '%')
            + (separateStageBudget && p.payout_kopeks != null ? ' · ' + money(p.payout_kopeks) : '')).join(', ')}</p>
      </li>)}</ul>
    </details>}
    <MechanicRates client={client} onSaved={refresh} />
    {model.history.length > 0 && <details><summary>История расчёта</summary><ol>{model.history.map(h => <li key={h.version}>
      {instantLabel(h.saved_at)} · {h.actor_name} · {h.operation === 'close' ? 'Закрытие' : 'Изменение'} · версия {h.version}
      {h.total_kopeks != null && <p>Исполнителям · {money(h.total_kopeks)}</p>}
      {h.people?.length ? <ul>{h.people.map(p => <li key={p.mechanic_id}>{p.name} · {fmt(p.kopeks)}</li>)}</ul> : null}
      {h.reserve_kopeks != null && <p>Премиальный фонд · {fmt(h.reserve_kopeks)}. Доп прем · {fmt(h.additional_kopeks)}</p>}
    </li>)}</ol></details>}
      </div>
      <aside class="owner-visit-aside" aria-label="Сводка расчёта">
        <section class="owner-visit-box">
          <h3>{separateStageBudget ? 'Лимит основных работ' : 'Потолок начислений'}</h3>
    <dl class="visit-value-list">
      {separateStageBudget ? <>
        <div><dt>«Цена» работ · прайс Б/н BYN минус 20%</dt><dd>{fmt(model.basis_kopeks)}</dd></div>
        {(wrappingSteps || savedSteps) && <>
          {model.wrapping_basis_kopeks !== model.basis_kopeks && <div><dt>«Цена» оклейки</dt><dd>{fmt(model.wrapping_basis_kopeks)}</dd></div>}
          <div><dt>Бюджет подготовки и загрева · по 3% «Цены» оклейки</dt><dd>{fmt(model.stage_budget_kopeks)}{model.stage_budget_kopeks != null && ' за этап'}</dd></div>
          <div><dt>«Цена» за вычетом подготовки и загрева</dt><dd>{fmt(model.budget_basis_kopeks)}</dd></div>
        </>}
        <div><dt>Лимит основных работ · 25%</dt><dd>{fmt(model.cap_kopeks)}</dd></div>
        <div><dt>Начислено за основные работы</dt><dd>{fmt(model.direct_kopeks)}</dd></div>
      </> : <>
        <div><dt>Внутренняя «Цена» выполненных работ</dt><dd>{fmt(model.basis_kopeks)}</dd></div>
        <div><dt>Потолок начислений · 25%</dt><dd>{fmt(model.cap_kopeks)}</dd></div>
      </>}
          </dl>
        </section>
        <section class="owner-visit-box">
          <h3>Премиальный фонд</h3>
          <dl class="visit-value-list payroll-fund">
      {row('Премиальный фонд · 5%', 'reserve', model.reserve_kopeks, model.automatic_reserve_kopeks, model.override_reserve_kopeks,
        separateStageBudget ? 'Коммерческая «Цена» · ' + fmt(model.reserve_basis_kopeks) : undefined)}
      {row('доп прем', 'additional', fund.additionalKopeks, fund.automaticAdditionalKopeks, model.override_additional_kopeks,
        model.closed ? undefined : 'Предварительно · начислится при закрытии')}
      <div><dt>Всего в премиальный фонд</dt><dd>{fmt(fund.totalKopeks)}</dd></div>
          </dl>
        </section>
        {order.status === 'closed' && <section class="owner-visit-box">
          <h3>Фактические выплаты</h3>
          <p>Выдача денег учитывается отдельно.</p>
          <a class="visit-text-action" href={scopedReport(order.id)}>Открыть отчёт <ArrowUpRight size={15} aria-hidden="true" /></a>
        </section>}
      </aside>
    </div>
    {message && (!editor || editor.key === 'roles') && <p role="status">{message}</p>}
  </div>;
}
export function OrderPayroll(props: Props) {
  return <section class="order-payroll" aria-label="Начисления и премиальный фонд">
    <h3>Расчёт механиков</h3>
    <Calculation {...props} />
  </section>;
}
