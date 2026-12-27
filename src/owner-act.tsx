import { ArrowUpRight, CircleCheck, FileText, LockKeyhole, Pencil } from 'lucide-preact';
import { paymentChannels, paymentStatuses, type ActPayment } from './act-payment-model.js';
import { formatOrderDay } from './order-calendar';
import { maskedVin } from './dashboard-order-table';
import { scopedReport } from './owner-order-frame';
import { Status } from './interface';
import { useOwnerData } from './owner-data';
import { useOwnerOrderDraftGuard } from './owner-order-draft-guard';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { read, type Money, type OwnerOrder } from './owner-model';
import { money } from './pay-model';
import { actVehicleName } from './vehicle-models';
import type { GarageClient } from './shift-model';
import { actPreview, actQuote, downloadAct, fieldsFrom, issueSnapshotAmount, templateBytes, type ActRecord, type ActFields } from './owner-act-model';
import './owner-act.css';

interface Props {
  order: OwnerOrder;
  client: GarageClient;
  price: Money | null;
  refreshPrice(): Promise<Money>;
  refreshOrder(): Promise<void>;
  close(message?: string): void;
}

type ActRegister =
  | { state: 'loading' | 'unavailable' | 'failed' }
  | { state: 'ready'; payment: ActPayment };

export function OwnerAct({ order, client, price, refreshPrice, refreshOrder, close }: Props) {
  const [record, setRecord] = useState<ActRecord | null>(null);
  const [fields, setFields] = useState<ActFields | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [retryReason, setRetryReason] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [register, setRegister] = useState<ActRegister>({ state: 'loading' });
  const { financeChanges } = useOwnerData();
  const issued = !!record?.number;
  useEffect(() => {
    if (!issued) return;
    let active = true;
    let generation = 0;
    async function update() {
      const current = ++generation;
      try {
        const rows = await read<ActPayment[]>(client, 'garage_act_payments');
        if (active && current === generation) {
          const payment = rows.find(row => row.order_id === order.id && row.number === record?.number);
          setRegister(payment ? { state: 'ready', payment } : { state: 'unavailable' });
        }
      } catch {
        if (active && current === generation) setRegister(previous => previous.state === 'ready'
          ? previous : { state: 'failed' });
      }
    }
    financeChanges.addEventListener('payment', update);
    financeChanges.addEventListener('receipts', update);
    void update();
    return () => {
      active = false;
      financeChanges.removeEventListener('payment', update);
      financeChanges.removeEventListener('receipts', update);
    };
  }, [client, issued, record?.number, order.id, financeChanges]);
  const alive = useRef(false);
  const sending = useRef(false);
  // Do not unmount an in-flight issue when switching to another document.
  useOwnerOrderDraftGuard(false, busy && sending.current);
  const firstField = useRef<HTMLInputElement>(null);
  const orderVersion = useRef(order.version);
  orderVersion.current = order.version;

  async function load(why = '') {
    setBusy(true);
    setMessage('');
    try {
      if (why === '40001') {
        await refreshOrder();
        if (!alive.current) return;
        await refreshPrice();
      }
      const fresh = await read<ActRecord>(client, 'garage_act_get', { p_order_id: order.id });
      if (!alive.current) return;
      setFields(previous => {
        const next = fieldsFrom(fresh);
        // A different order can claim the suggestion while this form is open.
        if (why === '23505' && previous && !fresh.number) {
          return { ...previous, number: next.number };
        }
        if (why === '40001' && previous && fresh.version === record?.version) return previous;
        return next;
      });
      setRecord(fresh);
      setRetryReason('');
      setMessage(why === '23505' ? 'Этот номер уже занят. Проверьте следующий номер и скачайте акт.'
        : why === '40001' ? 'Заказ или акт изменился. Проверьте обновлённые работы, сумму и реквизиты перед скачиванием.' : '');
    } catch (error) {
      if (!alive.current) return;
      setRetryReason(why || 'initial');
      setMessage((error as { code?: string }).code === '55000'
        ? 'Шаблон акта ещё не настроен.' : 'Не удалось загрузить реквизиты акта.');
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  useLayoutEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, [client, order.id]);
  useLayoutEffect(() => {
    if (!issued || detailsOpen) firstField.current?.focus({ preventScroll: true });
  }, [record, issued, detailsOpen]);

  const { quote, layout, agreed, jobs, groups, unpriced, totalKopeks, inconsistent } = actPreview(order, record, issued ? null : price);
  const payment = register.state === 'ready' ? register.payment : null;
  const frozenKopeks = register.state === 'loading' ? null : payment ? payment.amount_kopeks : issueSnapshotAmount(record);
  const verifiedIssuedTotal = issued && frozenKopeks !== null && frozenKopeks === totalKopeks;
  const month = fields?.actDate.slice(5, 7) || '';
  const serial = fields?.number.split('/')[0] ?? '';
  const mismatch = Boolean(record?.number && record.number.split('/')[1] !== month);
  const canDownload = Boolean(quote && totalKopeks !== null && !inconsistent && !mismatch &&
    (issued ? verifiedIssuedTotal : price));

  function field(key: keyof ActFields, value: string) {
    setFields(current => current && { ...current, [key]: value });
    setMessage('');
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (sending.current || !fields || !record || !canDownload) return;
    sending.current = true;
    setBusy(true);
    setMessage('');
    let phase: 'prices' | 'document' | 'save' = 'prices';
    try {
      const latest = issued ? null : await refreshPrice();
      if (!alive.current) return;
      const freshQuote = actQuote(order, record, latest);
      if (!freshQuote || orderVersion.current !== order.version || JSON.stringify(quote) !== JSON.stringify(freshQuote)) {
        setMessage('Состав работ или цены изменились. Проверьте заказ и скачайте акт ещё раз.');
        return;
      }
      const expectedAmounts = { mode: layout, quote: freshQuote };
      const data = { ...fields, number: record.number || serial + '/' + month,
        contractNumber: fields.contractNumber.trim(), vin: fields.vin.trim(), vehicle: actVehicleName(order.vehicle, order.vehicle_group_code),
        jobs, mode: layout, agreedTotal: agreed };
      phase = 'document';
      const [generator, chunks] = await Promise.all([import('./act-document'), read<string[]>(client, 'garage_act_template')]);
      if (!alive.current) return;
      const file = await generator.generateActDocument(templateBytes(chunks), data);
      const filename = generator.actFilename(data);
      if (!alive.current) return;
      if (orderVersion.current !== order.version) {
        setMessage('Заказ изменился. Проверьте работы и скачайте акт ещё раз.');
        return;
      }
      phase = 'save';
      const saved = await read<ActRecord>(client, 'garage_act_save', {
        p_order_id: order.id, p_number: data.number, p_contract_number: data.contractNumber,
        p_contract_date: data.contractDate, p_act_date: data.actDate, p_vin: data.vin, p_expected_version: record.version,
        p_expected_order_version: order.version, p_expected_amounts: expectedAmounts,
      });
      if (!alive.current) return;
      if (saved.number !== data.number) {
        await load('40001');
        return;
      }
      downloadAct(file, filename);
      close('Акт № ' + saved.number + ' готов к скачиванию.');
    } catch (failure) {
      if (!alive.current) return;
      const code = (failure as { code?: string }).code;
      if (phase === 'save' && (code === '23505' || code === '40001')) await load(code);
      else if (code === '42501') setMessage('Для скачивания акта нужен доступ владельца.');
      else if (code === '22023') setMessage('Проверьте номер, даты, VIN и реквизиты договора.');
      else if (phase === 'prices') setMessage('Не удалось проверить цены выполненных работ. Обновите заказ и повторите попытку.');
      else if (phase === 'document') setMessage('Не удалось сформировать документ. Проверьте доступность шаблона и повторите попытку.');
      else setMessage('Сохранение реквизитов не подтверждено. Повторите с теми же данными.');
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  }

  return <div class="owner-visit-split">
    <form onSubmit={submit} class="act-form owner-visit-box" aria-label="Акт выполненных работ">
    <header class="order-scope-heading">
      <h3>{record?.number ? 'Акт № ' + record.number : 'Акт выполненных работ'}</h3>
      {issued && <Status tone="ready" icon={CircleCheck}>Выдан</Status>}
    </header>
    {issued && record?.act_date && <time class="muted" dateTime={record.act_date}>от {formatOrderDay(record.act_date)}</time>}
    {record && fields && <>
      <dl class="act-parties">
        <div><dt>Автомобиль</dt><dd>{order.vehicle}</dd></div>
        {record.vin && <div><dt>VIN</dt><dd>{maskedVin(record.vin).replace(/^VIN /, '')}</dd></div>}
        <div><dt>Заказчик</dt><dd>{record.customer_name}</dd></div>
        <div><dt>Исполнитель</dt><dd>{record.contractor_name}</dd></div>
      </dl>
      <fieldset disabled={busy || Boolean(retryReason)}>
        {(!issued || detailsOpen) && <div class="act-fields">
          <label>Номер акта
            {record.number ? <input ref={firstField} value={record.number} readOnly /> :
              <span class="act-serial"><input ref={firstField} type="text" aria-label="Номер акта" inputMode="numeric" maxLength={15} pattern="[1-9][0-9]{0,14}" required
                value={serial} onInput={e => field('number', e.currentTarget.value)} /><span>/{month}</span></span>}
          </label>
          <label>Дата акта<input type="date" required min="0001-01-01" max="9999-12-31" value={fields.actDate}
            onInput={e => field('actDate', e.currentTarget.value)} /></label>
          <label>Номер договора<input type="text" maxLength={120} required value={fields.contractNumber}
            onInput={e => field('contractNumber', e.currentTarget.value)} /></label>
          <label>Дата договора<input type="date" required min="0001-01-01" max="9999-12-31" value={fields.contractDate}
            onInput={e => field('contractDate', e.currentTarget.value)} /></label>
          <label>VIN для акта<input type="text" maxLength={40} required value={fields.vin}
            onInput={e => field('vin', e.currentTarget.value)} /></label>
        </div>}
        {jobs.length > 0 && <ul class="act-work-list" aria-label="Работы в акте" role="list">
          {groups.map(group => <li key={group.label}><span>{group.label}</span>
            {(layout === 'grouped' || layout === 'weighted') && group.kopeks != null && (!issued || verifiedIssuedTotal)
              && <strong>{money(group.kopeks)}</strong>}
          </li>)}
        </ul>}
        {mismatch && <p role="alert">Месяц даты должен совпадать с месяцем сохранённого номера акта.</p>}
        {!issued && unpriced.length > 0 && <p role="alert">В разделе «Цены» укажите цену для клиента: {unpriced.map(job => job.name).join(', ')}.</p>}
        {!issued && inconsistent && <p role="alert">Суммы выполненных работ не совпадают с итогом заказа. Проверьте цены в разделе «Цены».</p>}
        {!issued && !jobs.length && <p role="status">{price ? 'В заказе нет выполненных работ.' : 'Ожидаем цены работ.'}</p>}
        {issued ? <p class="act-preview-total">Сумма при выдаче <strong>{register.state === 'loading' ? 'Проверяем…'
          : frozenKopeks !== null ? money(frozenKopeks) : payment ? 'Неизвестна' : 'Недоступна'}</strong></p>
          : totalKopeks !== null && <p class="act-preview-total">Итого по акту <strong>{money(totalKopeks)}</strong></p>}
      </fieldset>
    </>}
    {message && <p role="alert">{message}</p>}
    {busy && <p role="status">{sending.current ? 'Готовим документ…' : 'Загружаем реквизиты…'}</p>}
    <div class="button-row">
      <button class="button" type="button" disabled={sending.current} onClick={() => close()}>Закрыть</button>
      {issued && !detailsOpen && <button class="button" type="button" disabled={busy} onClick={() => setDetailsOpen(true)}>
        <Pencil size={15} aria-hidden="true" />Реквизиты
      </button>}
      {retryReason ? <button class="button" type="button" disabled={busy} onClick={() => void load(retryReason)}>Повторить загрузку</button>
        : record && <button type="submit" class="button button-primary"
            disabled={busy || !canDownload}><FileText size={15} aria-hidden="true" />Скачать Word</button>}
    </div>
  </form>
  <aside class="owner-visit-aside" aria-label="Оплата документа">
    {issued && <section class="owner-visit-box">
      <h3>Оплата акта</h3>
      {payment ? <dl class="visit-value-list">
        <div><dt>Отметка</dt><dd><Status tone={payment.status === 'paid' ? 'ready' : 'neutral'}
          icon={payment.status === 'paid' ? CircleCheck : undefined}>{paymentStatuses[payment.status]}</Status></dd></div>
        <div><dt>Способ</dt><dd>{paymentChannels[payment.channel]}</dd></div>
      </dl> : <p>{register.state === 'loading' ? 'Загружаем отметку об оплате…'
        : register.state === 'failed' ? 'Не удалось загрузить отметку об оплате.' : 'Отметка об оплате недоступна.'}</p>}
      <a class="visit-text-action" href={scopedReport(order.id)}>Показать в отчёте <ArrowUpRight size={15} aria-hidden="true" /></a>
    </section>}
    {issued && register.state !== 'loading' && <p class="act-frozen-note">
      <LockKeyhole size={17} aria-hidden="true" />{verifiedIssuedTotal
        ? 'Номер и сумма акта сохранены при выдаче. Исправление реквизитов их не меняет.'
        : frozenKopeks === null ? 'Не удалось подтвердить сумму при выдаче. Скачивание Word недоступно.'
        : 'Не удалось сверить сохранённые цены с суммой при выдаче. Скачивание Word недоступно.'}
    </p>}
  </aside>
  </div>;
}
