import { useRef, useState } from 'preact/hooks';
import { decimal, hundredths, money } from './pay-model';
import { Pencil } from 'lucide-preact';
import { ownerCustomerTotal } from './owner-order-frame';
import { errorText, read, type Money, type CommercialTerms } from './owner-model';
import type { GarageClient } from './shift-model';

export function OwnerCommercial({ client, orderId, terms, refresh, summary }: {
  client: GarageClient; orderId: string; terms: CommercialTerms; refresh(): Promise<void>; summary?: Money;
}) {
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState('');
  const [basis, setBasis] = useState(terms.basis);
  const [version, setVersion] = useState(terms.version);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [message, setMessage] = useState('');
  function edit() {
    setAmount(terms.agreed_total_kopeks == null ? '' : decimal(terms.agreed_total_kopeks));
    setBasis(terms.basis);
    setVersion(terms.version);
    setEditing(true);
    setMessage('');
  }
  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (sending.current || terms.version !== version) return;
    const cents = amount.trim() ? hundredths(amount) : null;
    if (amount.trim() && cents == null) { setMessage('Введите сумму в BYN с точностью до копейки.'); return; }
    sending.current = true;
    setBusy(true);
    try {
      await read(client, 'garage_save_commercial', { p_order_id: orderId, p_expected_version: version,
        p_agreed_total_kopeks: cents, p_basis: basis });
      setEditing(false);
      window.dispatchEvent(new CustomEvent('garage-order-finance-updated', { detail: orderId }));
      setMessage('Условия заказа сохранены.');
      try { await refresh(); } catch { setMessage('Условия сохранены. Обновите заказ для просмотра расчёта.'); }
    } catch (failure) {
      setMessage(errorText(failure));
      await refresh().catch(() => {});
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  const internal = terms.internal_total_kopeks;
  const base = terms.basis_total_kopeks;
  const total = summary ? ownerCustomerTotal(summary) : terms.agreed_total_kopeks;
  const difference = terms.catalogue_total_kopeks != null && total != null ? total - terms.catalogue_total_kopeks : null;
  return <div class="order-commercial" aria-label="Договорная цена и база расчёта">
    {summary ? <section class="owner-visit-box">
      <h3>Для клиента</h3>
      <p class="visit-price-total" data-price-kind="effective">{total == null ? 'Уточните цену работ' : money(total)}</p>
      <dl class="visit-value-list">
        <div><dt>Способ</dt><dd>{terms.agreed_total_kopeks == null ? 'По работам' : 'Договорная сумма'}</dd></div>
        <div><dt>Прайс</dt><dd>{terms.catalogue_total_kopeks == null ? 'Не указан' : money(terms.catalogue_total_kopeks)}</dd></div>
        {difference != null && <div><dt>Разница</dt><dd>{money(difference)}</dd></div>}
      </dl>
      {!editing && <button class="visit-text-action" type="button" onClick={edit} aria-label="Изменить договорную сумму заказа">
        <Pencil size={15} aria-hidden="true" />Изменить условия
      </button>}
    </section> : <h3>Договорная цена и база расчёта</h3>}
    {editing ? <form onSubmit={save}><fieldset disabled={busy}>
      <label>Договорная сумма за заказ, BYN<input type="text" inputMode="decimal" placeholder="По ценам работ"
        value={amount} onInput={e => setAmount(e.currentTarget.value)} /></label>
      <label>От какой суммы считать 80%<select value={basis} onChange={e => setBasis(e.currentTarget.value as CommercialTerms['basis'])}>
        <option value="catalogue">Прайс б/н BYN</option>
        <option value="agreed">Согласованная цена для клиента</option>
      </select></label>
      <p class="field-hint">Сохранено · {terms.agreed_total_kopeks == null ? 'По ценам работ' : money(terms.agreed_total_kopeks)}
        {' · '}{terms.basis === 'catalogue' ? 'Прайс б/н BYN' : 'Согласованная цена'}</p>
      <p class="field-hint">Эта база применяется к расходникам и взносу 5% в премиальный фонд.</p>
      {terms.version !== version && <p role="alert">Условия изменились.
        {' '}<button type="button" class="button" onClick={edit}>Загрузить текущие условия</button></p>}
      <div class="button-row"><button class="button button-primary" type="submit" disabled={terms.version !== version}>Сохранить условия</button>
        <button class="button" type="button" onClick={() => { setEditing(false); setMessage(''); }}>Отмена</button></div>
    </fieldset></form> : <>
      {!summary && <button class="button" type="button" onClick={edit}>Договорная сумма · {terms.agreed_total_kopeks == null ? 'по ценам работ' : money(terms.agreed_total_kopeks)}</button>}
      <section class="owner-visit-box">
        <h3>Внутренний расчёт</h3>
        <dl class="visit-value-list">
          <div><dt>База</dt><dd>{terms.basis === 'catalogue' ? 'Прайс б/н BYN' : 'Согласованная цена'}</dd></div>
          <div><dt>Сумма</dt><dd>{base == null ? 'Уточните цены' : money(base)}</dd></div>
          <div><dt>20%</dt><dd>{base != null && internal != null ? money(base - internal) : 'Уточните цены'}</dd></div>
          <div class="visit-value-total"><dt>80%</dt><dd>{internal != null ? money(internal) : 'Уточните цены'}</dd></div>
        </dl>
      </section>
    </>}
    {message && <p role="status">{message}</p>}
  </div>;
}
