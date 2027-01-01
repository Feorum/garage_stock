import { useEffect, useRef, useState } from 'preact/hooks';
import { Car, ChevronDown, ClipboardList, Plus, Trash2, UserRound, UsersRound } from 'lucide-preact';
import { VEHICLE_GROUPS } from './catalogue.js';
import { availableWorks, errorText, isConflict, sameWorkOrHoodVariant, workName, type Money, type OwnerOrder } from './owner-model';
import { orderVehicleChoices, vehicleGroupLabel } from './vehicle-models';
import { useOwnerData, useResource } from './owner-data';
import { primaryTasks, taskName } from './shift-model';
import { decimal, hundredths, money } from './pay-model';
import { readRpc } from './workspace-rpc';
import { workshopDay, type Client, type Navigate } from './workspace-types';
import { blankProfile, privateClientText, readDirectory, type Customer } from './service-documents/profiles';
import { useOwnerOrderDraftGuard } from './owner-order-draft-guard';
import { qualifies, quoteWithGift } from './owner-gift';
import './owner-order-create.css';

type Line = { id: string; code: string; name: string; price: string; tint: string; saved?: boolean; locked?: boolean };
type Mode = 'standard' | 'custom';
type VisitMode = Mode | 'grey';

export interface OwnerCreation {
  mode: VisitMode;
  intake_source?: 'owner' | 'manager';
  gift_code?: string | null;
  customer_id: string;
  documents_enabled: boolean;
  released: boolean;
  crew: string[];
  draft_prices?: Record<string, number | null>;
  draft_price_versions?: Record<string, number>;
  draft_total?: number | null;
  commercial_version?: number;
}

const newLine = (code = ''): Line => ({ id: crypto.randomUUID(), code, name: '', price: '', tint: '' });

function amountField(value: string) {
  return value.trim() ? hundredths(value) : null;
}

interface Props {
  client: Client; navigate: Navigate; initialMode?: Mode; seed?: OwnerOrder; close(): void;
}

export function OwnerOrderCreate(props: Props) {
  const { orders } = useOwnerData();
  const orderId = props.seed?.id;
  const [draft, setDraft] = useState<{ seed?: OwnerOrder; revision: number }>({ revision: 0 });
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    if (!orderId) return;
    let active = true;
    setLoadError(false);
    void orders.refresh(true).then(() => {
      if (!active) return;
      const current = orders.get();
      const latest = current.data?.find(order => order.id === orderId);
      if (current.failed || !latest) setLoadError(true);
      else setDraft({ seed: latest, revision: 0 });
    });
    return () => { active = false; };
  }, [orders, orderId, attempt]);

  if (orderId && !draft.seed) return loadError
    ? <p role="alert" class="notice">Не удалось загрузить сохранённую версию.{' '}
      <button type="button" class="button" onClick={() => setAttempt(value => value + 1)}>Повторить</button>{' '}
      <button type="button" class="button" onClick={props.close}>Отмена</button></p>
    : <p role="status">Загружаем форму…</p>;

  return <OwnerOrderCreateForm key={draft.revision} {...props} seed={draft.seed}
    replaceSeed={seed => setDraft(current => ({ seed, revision: current.revision + 1 }))} />;
}

function OwnerOrderCreateForm({ client, navigate, initialMode = 'standard', seed, close, replaceSeed }: Props & {
  replaceSeed(seed: OwnerOrder): void;
}) {
  const data = useOwnerData();
  const staff = useResource(data.staff);
  const giftOffer = useResource(data.gift);
  const creation = seed?.owner_creation;
  const [mode, setMode] = useState<Mode>(creation ? creation.mode === 'standard' ? 'standard' : 'custom' : initialMode);
  const [grey, setGrey] = useState(creation?.mode === 'grey');
  const [addedGift, setAddedGift] = useState<string>();
  const [intakeSource, setIntakeSource] = useState(creation?.intake_source ?? 'owner');
  const [vehicle, setVehicle] = useState(seed?.vehicle ?? '');
  const [group, setGroup] = useState(seed?.vehicle_group_code === 'UNLISTED' ? '' : seed?.vehicle_group_code ?? '');
  const [date, setDate] = useState(seed?.planned_date ?? (initialMode === 'custom' ? workshopDay() : ''));
  const [vin, setVin] = useState(seed?.vin ?? '');
  const [colour, setColour] = useState(seed?.colour ?? '');
  const [priority, setPriority] = useState(seed?.priority ?? 'normal');
  const [instructions, setInstructions] = useState(seed?.instructions ?? '');
  const [crew, setCrew] = useState<string[]>(creation?.crew ?? []);
  const [agreed, setAgreed] = useState(creation?.draft_total == null ? '' : decimal(creation.draft_total));
  const [directory, setDirectory] = useState<Customer[]>();
  const [directoryError, setDirectoryError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [customer, setCustomer] = useState(creation?.customer_id ?? '');
  const [name, setName] = useState('');
  const [customerKind, setCustomerKind] = useState<'person' | 'company'>('person');
  const [lines, setLines] = useState<Line[]>(() => primaryTasks(seed?.tasks ?? []).filter(task => task.status !== 'cancelled').map(task => ({
    id: task.id, code: task.work_code === 'OWNER_WORK' ? '' : task.work_code ?? '',
    saved: true, locked: task.status !== 'pending',
    tint: String(task.options?.tint_percent ?? ''), name: taskName(task),
    price: creation?.draft_prices?.[task.id] == null ? '' : decimal(creation.draft_prices[task.id]!),
  })));
  const [quote, setQuote] = useState<{ key: string; total: number | null; charge: number | null; giftVersion?: number }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [dirty, setDirty] = useState(false);
  const request = useRef<{ key: string; id: string; customerId: string }>();
  const saving = useRef(false);
  const acknowledgeSave = useOwnerOrderDraftGuard(dirty, pending);

  useEffect(() => {
    let active = true;
    setDirectoryError(false);
    readDirectory(client).then(value => { if (active) setDirectory(value.clients); })
      .catch(() => { if (active) setDirectoryError(true); });
    return () => { active = false; };
  }, [client, retry]);

  const catalogue = lines.filter(line => line.code);
  const giftCode = catalogue.some(line => line.code === (addedGift ?? creation?.gift_code))
    ? addedGift ?? creation?.gift_code ?? undefined : undefined;
  const eligibleGift = qualifies(giftOffer.data ?? null, group, catalogue.map(line => line.code));
  const cataloguePayload = catalogue.map(line => ({ ...(line.saved ? { id: line.id } : {}), work_code: line.code,
    options: line.code === 'W19' ? { tint_percent: Number(line.tint) } : {} }));
  const catalogueKey = JSON.stringify(cataloguePayload);
  useEffect(() => {
    const tasks = JSON.parse(catalogueKey) as typeof cataloguePayload;
    if (!tasks.length || !group || tasks.some(task => task.work_code === 'W19' && !task.options.tint_percent)) return;
    const controller = new AbortController();
    const key = group + catalogueKey + (giftCode ?? '');
    readRpc<Money>(client, 'garage_quote_order', { p_vehicle_group_code: group, p_tasks: tasks,
      ...(seed ? { p_order_id: seed.id } : {}) }, controller.signal)
      .then(input => {
        if (controller.signal.aborted) return;
        const result = quoteWithGift(input, giftCode);
        const total = result.effective_total_kopeks ?? (result.net_amount == null ? null : Math.round(result.net_amount * 100));
        const items = result.tasks ?? result.items;
        const charge = items?.length ? items.reduce<number | null>((sum, row) => {
          const price = row.effective_kopeks;
          return sum == null || price == null ? null : sum + Math.round(price / 5);
        }, 0) : total == null ? null : Math.round(total / 5);
        setQuote({ key, total, charge, giftVersion: items?.find(row => row.work_code === giftCode)?.private_version });
      })
      .catch(() => { if (!controller.signal.aborted) setQuote({ key, total: null, charge: null }); });
    return () => controller.abort();
  }, [client, group, catalogueKey, giftCode, seed?.id]);

  const customPrices = lines.filter(line => !line.code).map(line => amountField(line.price));
  const quoteKey = group + catalogueKey + (giftCode ?? '');
  const catalogueTotal = catalogue.length === 0 ? 0 : quote?.key === quoteKey ? quote.total : null;
  const total = catalogueTotal == null || customPrices.some(price => price == null) || !lines.length ? null
    : customPrices.reduce<number>((sum, price) => sum + (price ?? 0), catalogueTotal);
  const savedAgreed = creation?.draft_total ?? null;
  const visitAgreed = mode === 'custom' ? amountField(agreed) : creation?.mode === 'standard' ? savedAgreed : null;
  const usesAgreed = mode === 'custom' ? Boolean(agreed.trim()) : visitAgreed !== null;
  const agreedTotal = usesAgreed ? visitAgreed : total;
  const calculatorCharge = catalogue.length === 0 ? 0 : quote?.key === quoteKey ? quote.charge : null;
  const charge = agreedTotal === null ? null : grey ? 0 : usesAgreed
    ? Math.round(agreedTotal / 5) : calculatorCharge === null ? null
      : customPrices.reduce<number>((sum, value) => sum + Math.round((value ?? 0) / 5), calculatorCharge);
  const draft = mode === 'custom' && (!lines.length || !crew.length);
  const selectedModel = orderVehicleChoices.find(choice => choice.label === vehicle);

  function changeLine(id: string, value: Partial<Line>) {
    setLines(current => current.map(line => line.id === id ? { ...line, ...value } : line));
  }

  async function reload() {
    if (!seed || saving.current || !window.confirm('Загрузить сохранённую версию и сбросить правки в форме?')) return;
    saving.current = true;
    setPending(true);
    try {
      await data.orders.refresh(true);
      const current = data.orders.get();
      if (current.failed) { setError('Не удалось загрузить сохранённую версию.'); return; }
      const latest = current.data?.find(order => order.id === seed.id);
      if (!latest || latest.status !== 'published' || latest.vehicle_workflow?.state === 'review') {
        setError('Заказ больше недоступен для редактирования.');
        return;
      }
      acknowledgeSave();
      replaceSeed(latest);
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  async function submit() {
    if (saving.current || conflict) return;
    const newProfile = { ...blankProfile, kind: customerKind, name: name.trim() };
    if (!customer || (customer === 'new' && (!newProfile.name || privateClientText(newProfile)))) {
      setError('Выберите заказчика или укажите ФИО либо название организации.');
      return;
    }
    if (mode === 'standard' && (!lines.length || !crew.length)) {
      setError('Добавьте работу и выберите хотя бы одного механика.');
      return;
    }
    if (usesAgreed && visitAgreed === null) {
      setError('Введите согласованную сумму в BYN.');
      return;
    }
    if (addedGift && giftCode && !eligibleGift) {
      setError('Проверьте состав работ для акции или уберите подарок.');
      return;
    }
    if (addedGift && giftCode && (quote?.key !== quoteKey || quote.giftVersion == null)) {
      setError('Дождитесь расчёта стоимости подарка.');
      return;
    }
    if (lines.some(line => line.code ? !availableWorks(group).includes(line.code) || (line.code === 'W19' && !line.tint)
      : !line.name.trim() || Boolean(line.price.trim() && amountField(line.price) === null))) {
      setError('Проверьте названия и цены работ, группу автомобиля и вариант тонировки.');
      return;
    }
    const visit = {
      mode: mode === 'custom' && grey ? 'grey' : mode, intake_source: intakeSource,
      vehicle: vehicle.trim(), vehicle_group_code: group,
      planned_date: date, vin, colour, priority, instructions, crew: [...crew].sort(),
      ...(addedGift && giftCode ? { gift_code: giftCode, gift_version: quote?.giftVersion } : {}),
      ...(visitAgreed !== savedAgreed ? { agreed_total: visitAgreed, commercial_version: creation?.commercial_version ?? 0 } : {}),
      services: lines.map(line => {
        const identity = line.saved ? { id: line.id } : {};
        if (line.code) return { ...identity, code: line.code, options: line.code === 'W19' ? { tint_percent: Number(line.tint) } : {} };
        const name = line.name.trim();
        const price = amountField(line.price);
        if (!line.saved) return { name, price };
        const original = seed?.tasks.find(task => task.id === line.id);
        const changed = price !== (creation?.draft_prices?.[line.id] ?? null) || (original && name !== taskName(original).trim());
        return { ...identity, name, ...(changed ? { price, price_version: creation?.draft_price_versions?.[line.id] ?? 0 } : {}) };
      }),
    };
    const chosenProfile = customer === 'new' ? newProfile : undefined;
    const key = JSON.stringify([visit, customer, chosenProfile]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID(), customerId: crypto.randomUUID() };
    saving.current = true;
    setPending(true);
    setError('');
    try {
      const saved = await readRpc<{ order_id: string }>(client, 'garage_save_owner_visit', {
        p_order_id: seed?.id ?? null, p_version: seed?.version ?? 0,
        p_visit: { ...visit, customer_id: chosenProfile ? request.current.customerId : customer,
          ...(chosenProfile ? { new_customer: chosenProfile } : {}) }, p_request_id: request.current.id,
      });
      if (!saved?.order_id) throw new Error('Сохранение не подтверждено.');
      setDirty(false);
      await data.refreshBoard().catch(() => {});
      window.dispatchEvent(new Event('garage-orders-changed'));
      acknowledgeSave();
      navigate('orders', saved.order_id);
    } catch (reason) {
      setError(errorText(reason));
      setConflict(Boolean(seed) && isConflict(reason));
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  return <form class="owner-create" aria-label={seed ? 'Изменить заказ' : 'Новый заказ'} onInput={() => setDirty(true)}
    onSubmit={event => { event.preventDefault(); void submit(); }}>
    <fieldset disabled={pending} class="owner-create-fields">
      <label class="owner-create-mode">Тип заказа
        <select value={mode} disabled={creation?.released} onInput={event => {
          const next = event.currentTarget.value as Mode;
          if (next === 'standard' && (grey || agreed.trim()) && !window.confirm('Сбросить настройки кастомного расчёта?')) {
            event.currentTarget.value = mode;
            return;
          }
          if (next === 'standard') { setGrey(false); setAgreed(''); }
          setMode(next);
          setDirty(true);
        }}>
          <option value="standard">Стандарт</option><option value="custom">Кастомный</option>
        </select>
      </label>
      {mode === 'custom' && <label class="owner-create-grey"><input type="checkbox" checked={grey} disabled={creation?.released}
        onInput={event => setGrey(event.currentTarget.checked)} /> Серый заказ</label>}

      <section class="owner-create-block" aria-labelledby="create-vehicle">
        <h2 id="create-vehicle"><Car size={19} aria-hidden="true" /> Автомобиль</h2>
        <div class="owner-create-grid">
          <label>Автомобиль<input value={vehicle} list="owner-order-vehicles" required maxLength={200} onInput={event => {
            const value = event.currentTarget.value;
            setVehicle(value);
            const match = orderVehicleChoices.find(choice => choice.label === value);
            if (match) setGroup(match.group);
          }} /></label>
          <datalist id="owner-order-vehicles">{orderVehicleChoices.map(choice => <option key={choice.label} value={choice.label} />)}</datalist>
          <label>Плановая дата<input type="date" value={date} onInput={event => setDate(event.currentTarget.value)} /></label>
        </div>
        <details class="owner-create-details"><summary>Дополнительно <ChevronDown size={16} aria-hidden="true" /></summary>
          <div class="owner-create-grid">
            <label>VIN<input value={vin} autoComplete="off" maxLength={40} onInput={event => setVin(event.currentTarget.value)} /></label>
            <label>Цвет<input value={colour} maxLength={80} onInput={event => setColour(event.currentTarget.value)} /></label>
            <label>Приоритет<select value={priority} onInput={event => setPriority(event.currentTarget.value)}>
              <option value="normal">Обычный</option><option value="high">Высокий</option><option value="urgent">Срочный</option>
            </select></label>
          </div>
          <label>Указания для команды<textarea rows={3} maxLength={4000} value={instructions}
            onInput={event => setInstructions(event.currentTarget.value)} /></label>
        </details>
        <label>Источник заказа<select value={intakeSource} onInput={event => {
          setIntakeSource(event.currentTarget.value === 'manager' ? 'manager' : 'owner');
          setDirty(true);
        }}>
          <option value="owner">Владелец</option><option value="manager">Менеджеры</option>
        </select></label>
      </section>

      <section class="owner-create-block" aria-labelledby="create-customer">
        <h2 id="create-customer"><UserRound size={19} aria-hidden="true" /> Заказчик</h2>
        {directoryError && <p role="alert">Справочник недоступен. <button class="button" type="button" onClick={() => setRetry(value => value + 1)}>Повторить</button></p>}
        <label>Профиль заказчика<select value={customer} disabled={!directory} onInput={event => setCustomer(event.currentTarget.value)}>
          <option value="">{directory ? 'Выберите заказчика' : 'Загружаем справочник…'}</option>
          <option value="new">Добавить заказчика</option>
          {directory?.map(entry => <option key={entry.id} value={entry.id}>{entry.profile.name}</option>)}
        </select></label>
        {customer === 'new' && <div class="owner-create-grid">
          <label>Тип заказчика<select value={customerKind} onInput={event => setCustomerKind(event.currentTarget.value as typeof customerKind)}>
            <option value="person">Физическое лицо</option><option value="company">Организация</option>
          </select></label>
          <label>{customerKind === 'person' ? 'ФИО' : 'Название организации'}<input value={name} required maxLength={240}
            onInput={event => setName(event.currentTarget.value)} /></label>
        </div>}
      </section>

      <section class="owner-create-block" aria-labelledby="create-services">
        <h2 id="create-services"><ClipboardList size={19} aria-hidden="true" /> Работы</h2>
        <details class="owner-create-details" open={catalogue.length > 0 || undefined}>
          <summary>Работы из прайса <ChevronDown size={16} aria-hidden="true" /></summary>
          <label>Группа автомобиля<select value={group} disabled={catalogue.some(line => line.locked)} onInput={event => setGroup(event.currentTarget.value)}>
            <option value="">{selectedModel ? 'Уточните группу' : 'Выберите группу'}</option>
            {VEHICLE_GROUPS.map(item => <option key={item.code} value={item.code}>{vehicleGroupLabel(item)}</option>)}
          </select></label>
          <label>Добавить работу из прайса<select value="" disabled={!group} onInput={event => {
            const code = event.currentTarget.value;
            if (code) setLines(current => [...current.filter(line => !sameWorkOrHoodVariant(code, line.code)), newLine(code)]);
            event.currentTarget.value = '';
            setDirty(true);
          }}>
            <option value="">Выберите работу</option>
            {availableWorks(group).filter(code => !catalogue.some(line => line.code === code || (line.locked && sameWorkOrHoodVariant(code, line.code)))).map(code =>
              <option key={code} value={code}>{workName(code)}</option>)}
          </select></label>
        </details>
        {lines.length > 0 && <ul class="owner-create-work">{lines.map((line, index) => <li key={line.id}>
          <div>
            {line.code ? <strong>{workName(line.code)}{line.code === giftCode ? ' · Подарок' : ''}</strong> : <div class="owner-create-grid">
              <label>Название работы {index + 1}<input required readOnly={line.locked} maxLength={200} value={line.name}
                onInput={event => changeLine(line.id, { name: event.currentTarget.value })} /></label>
              <label>Цена, BYN · Работа {index + 1}<input inputMode="decimal" readOnly={line.locked} value={line.price}
                onInput={event => changeLine(line.id, { price: event.currentTarget.value })} /></label>
            </div>}
            {line.code === 'W19' && <label>Тонировка<select required disabled={line.locked} value={line.tint}
              onInput={event => changeLine(line.id, { tint: event.currentTarget.value })}>
              <option value="">Выберите процент</option><option value="5">5%</option><option value="15">15%</option>
            </select></label>}
          </div>
          {!line.locked && <button type="button" class="button owner-create-remove" aria-label={'Убрать работу ' + (line.name || (line.code ? workName(line.code) : index + 1))}
            onClick={() => { setLines(current => current.filter(item => item.id !== line.id)); setDirty(true); }}>
            <Trash2 size={17} aria-hidden="true" />
          </button>}
        </li>)}</ul>}
        <button type="button" class="button owner-create-add" onClick={() => { setLines(current => [...current, newLine()]); setDirty(true); }}>
          <Plus size={18} aria-hidden="true" /> Добавить свою работу
        </button>
        {eligibleGift && !giftCode && giftOffer.data && <button type="button" class="button" onClick={() => {
          const code = giftOffer.data!.work_code;
          if (!catalogue.some(line => line.code === code)) setLines(current => [...current, newLine(code)]);
          setAddedGift(code);
          setDirty(true);
        }}>Добавить подарок · {workName(giftOffer.data.work_code)}</button>}
        {mode === 'custom' && <details class="owner-create-details" open={agreed.trim() ? true : undefined}>
          <summary>Согласованная сумма <ChevronDown size={16} aria-hidden="true" /></summary>
          <label>Сумма за заказ, BYN<input inputMode="decimal" value={agreed} onInput={event => setAgreed(event.currentTarget.value)} /></label>
        </details>}
      </section>

      <section class="owner-create-block" aria-labelledby="create-crew">
        <h2 id="create-crew"><UsersRound size={19} aria-hidden="true" /> Механики</h2>
        {staff.failed && <p role="alert">Не удалось загрузить механиков. <button type="button" class="button"
          onClick={() => void data.staff.refresh(true)}>Повторить</button></p>}
        {!staff.data && !staff.failed && <p role="status">Загружаем механиков…</p>}
        <div class="owner-create-crew">{staff.data?.map(person => <label key={person.id}>
          <input type="checkbox" checked={crew.includes(person.id)} onInput={event => {
            const checked = event.currentTarget.checked;
            setCrew(current => checked ? [...current, person.id] : current.filter(id => id !== person.id));
          }} />
          {person.name}
        </label>)}</div>
      </section>
    </fieldset>
    {error && <p class="notice" role="alert">{error} {conflict && <button class="button" type="button" disabled={pending}
      onClick={() => void reload()}>Загрузить сохранённую версию</button>}</p>}
    <footer class="owner-create-footer">
      <div><small>К оплате клиентом</small>
        <strong>{agreedTotal === null || charge === null ? 'Не определена' : money(agreedTotal + charge)}</strong>
        {agreedTotal !== null && charge !== null && <small>{grey ? 'Без надбавки' : 'В том числе надбавка 20% · ' + money(charge)}</small>}
      </div>
      <button type="button" class="button" disabled={pending} onClick={close}>Отмена</button>
      <button type="submit" class="button button-primary" disabled={pending || conflict || !directory}>
        {pending ? 'Сохраняем…' : draft ? 'Сохранить черновик' : 'Сохранить заказ'}
      </button>
    </footer>
  </form>;
}
