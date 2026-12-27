import { Building2, CarFront, Contact, FileText, LockKeyhole, RotateCcw } from 'lucide-preact';
import { customerKeys, shopKeys, type Context, type Values } from './drafts';
import { workshopLabels, type Once } from './profiles';
import type { Draft } from './model';
import { baseTemplate, type ContractTemplate, type Revision } from './document-text';
import type { Change } from './line-editor';

interface Props {
  context: Context;
  values: Values;
  change: Change;
  parties(patch: Partial<Pick<Values, 'customer' | 'workshop'>>): void;
  once: Once;
  setOnce(value: Once): void;
}

export function DocumentFields({ context, values, change, parties, once, setOnce }: Props) {
  const { customer, workshop, draft } = values;
  const person = customer.kind === 'person';
  const contract = draft.kind === 'contract', workOrder = draft.kind === 'workOrder';
  const labels = {
    name: person ? 'ФИО заказчика' : 'Наименование заказчика',
    address: person ? 'Адрес проживания' : 'Юридический адрес клиента',
    unp: 'УНП клиента', postal: 'Почтовый адрес', representative: 'Представитель в родительном падеже',
    basis: 'Основание полномочий', signature: 'Фамилия и инициалы для подписи',
  };
  const clients = customerKeys(draft.kind, customer.kind);
  const shops = shopKeys(draft.kind);
  function input(key: keyof Pick<Draft, 'brand' | 'model' | 'plate' | 'year' | 'mileage' | 'vin' | 'carOwner' | 'preparedBy' | 'vehicle'>,
    label: string) {
    return <label>{label}<input data-doc-field={'document.' + key}
      maxLength={key === 'year' ? 4 : key === 'vin' ? 40 : key === 'mileage' ? 9 : 240}
      inputMode={key === 'year' || key === 'mileage' ? 'numeric' : 'text'}
      value={draft[key]} onInput={e => change({ [key]: e.currentTarget.value })}/></label>;
  }
  return <aside class="doc-fields" aria-label="Данные документа">
    <section class="doc-stack">
      <h4><FileText size={16}/>Реквизиты документа</h4>
      <label>{contract ? 'Номер договора' : workOrder ? 'Номер заказ-наряда (если есть)' : 'Номер счёта'}
        <input data-doc-field="document.number" maxLength={50} value={draft.number} onInput={e => change({ number: e.currentTarget.value })}/></label>
      <label>Дата документа<input type="date" min="0001-01-01" max="9999-12-31" data-doc-field="document.date" value={draft.date}
        onInput={e => change({ date: e.currentTarget.value })}/></label>
      {draft.kind !== 'invoice' && <label>{contract ? 'Действует до' : 'Дата выдачи автомобиля'}
        <input type="date" min={draft.date} max="9999-12-31" data-doc-field="document.endDate" value={draft.endDate}
          onInput={e => change({ endDate: e.currentTarget.value })}/></label>}
    </section>
    {contract && <section class="doc-nonpersistent doc-stack">
      <h4><LockKeyhole size={15}/>Разовые данные</h4>
      {person ? <>
        <label>Паспорт<input data-doc-field="once.passport" autoComplete="off" maxLength={400} spellcheck={false}
          placeholder="Серия, номер, дата и кем выдан" value={once.passport}
          onInput={e => setOnce({ ...once, passport: e.currentTarget.value })}/></label>
        <label>Личный номер<input data-doc-field="once.personalId" autoComplete="off" maxLength={40} spellcheck={false}
          value={once.personalId} onInput={e => setOnce({ ...once, personalId: e.currentTarget.value })}/></label>
      </> : <label>Банковские реквизиты клиента<textarea data-doc-field="once.bankLines" autoComplete="off"
          maxLength={2000} rows={4} spellcheck={false} placeholder="Счета с валютой, банк и БИК. Каждая запись с новой строки."
          value={once.bankLines} onInput={e => setOnce({ ...once, bankLines: e.currentTarget.value })}/></label>}
      <small>Только для этого файла. В черновик и шаблон не попадут.</small>
    </section>}
    {!contract && <section class="doc-stack">
      <h4 data-origin="order"><CarFront size={17}/>Автомобиль</h4>
      {workOrder ? <>
        <div class="doc-fields-pair">{input('brand', 'Марка')}{input('model', 'Модель')}</div>
        {input('vin', 'VIN или номер кузова')}
        <div class="doc-fields-pair">{input('year', 'Год выпуска')}{input('mileage', 'Пробег, км')}</div>
        {input('carOwner', 'Владелец автомобиля')}{input('preparedBy', 'Заказ оформил')}
      </> : input('vehicle', 'Автомобиль в счёте')}
      {input('plate', 'Регистрационный номер')}
    </section>}
    <details class="doc-party-fields" data-origin="customer">
      <summary><Contact size={17}/>Заказчик</summary>
      <div class="doc-stack">
        <small>Правки относятся только к этому документу.</small>
        {clients.map(key => <label key={key}>{labels[key]}
          <input data-doc-field={'customer.' + key} value={customer[key]} maxLength={key === 'unp' ? 9 : key === 'name' ? 240 : 400}
            onInput={e => parties({ customer: { ...customer, [key]: e.currentTarget.value } })}/>
        </label>)}
        <button type="button" class="visit-text-action" onClick={() => parties({ customer: context.customer.profile })}>
          <RotateCcw size={15}/>Вернуть из профиля</button>
      </div>
    </details>
    <details class="doc-party-fields" data-origin="workshop">
      <summary><Building2 size={17}/>Мастерская</summary>
      <div class="doc-stack">
        <small>Правки относятся только к этому документу.</small>
        {shops.map(key => <label key={key}>{workshopLabels[key]}
          <input data-doc-field={'workshop.' + key} value={workshop[key]} maxLength={key === 'taxId' ? 9 : 400}
            onInput={e => parties({ workshop: { ...workshop, [key]: e.currentTarget.value } })}/>
        </label>)}
        <button type="button" class="visit-text-action" onClick={() => parties({ workshop: context.workshop.details })}>
          <RotateCcw size={15}/>Вернуть реквизиты</button>
      </div>
    </details>
  </aside>;
}

export function TemplateFields({ company, latest, value, edit }: {
  company: boolean; latest: Revision; value: ContractTemplate; edit(next: ContractTemplate): void;
}) {
  const original = baseTemplate(company ? 'company' : 'person');
  return <aside class="doc-fields doc-template" aria-label="Правила шаблона">
      <section class="doc-stack">
        <h4>Шаблон {company ? 'для организаций' : 'для физических лиц'}</h4>
        <p>Изменения попадут в этот и новые договоры данного типа. Ранее сохранённые версии останутся доступны в своих черновиках.</p>
        <p>Текст в фигурных скобках заменяется данными договора. Каждая переменная нужна один раз в своём разделе.</p>
        <small>В постоянный текст не добавляйте данные конкретного клиента.</small>
        <button type="button" class="visit-text-action" onClick={() => {
          if (window.confirm('Вернуть исходный текст в редактор? Для применения нужно будет сохранить шаблон.')) edit(original);
        }}><RotateCcw size={15}/>Исходный текст</button>
        <small>Текущая редакция · {latest.version || 'Исходная'}</small>
      </section>
    <section class="doc-stack" aria-label="Постоянный текст договора">
      <label>Заголовок<input value={value.title} maxLength={160} onInput={e => edit({ ...value, title: e.currentTarget.value })}/></label>
      <label>Вводная часть<textarea value={value.opening} rows={5} maxLength={4000}
        onInput={e => edit({ ...value, opening: e.currentTarget.value })}/></label>
      <label>Условия договора<textarea value={value.terms} rows={28} maxLength={40000}
        onInput={e => edit({ ...value, terms: e.currentTarget.value })}/></label>
      <small>Город, дата, таблица реквизитов и подписи заполняются отдельно.</small>
    </section>
  </aside>;
}
