import { Building2, Pencil, Plus, Search, Trash2, Upload } from 'lucide-preact';
import { useRef, useState } from 'preact/hooks';
import { readRpc } from '../workspace-rpc';
import { accessDenied } from '../workspace-resource';
import { useOwnerOrderDraftGuard } from '../owner-order-draft-guard';
import type { Client } from '../workspace-types';
import {
  blankProfile, emptyWorkshop, profileFields, workshopFields, workshopLabels, writeProfile, writeWorkshop,
  type ClientProfile, type Customer, type Directory, type Workshop,
} from './profiles';

export function CustomerPicker({ clients, saved, choose, create }: {
  clients: Customer[]; saved: string[]; choose(id: string): void; create(): void;
}) {
  const [query, setQuery] = useState('');
  const matches = clients.filter(({ profile: p }) =>
    [p.name, p.address, p.unp].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a,b) => Number(saved.includes(b.id)) - Number(saved.includes(a.id)));
  return <section class="owner-visit-box doc-stack" aria-label="Справочник клиентов">
    <div class="order-scope-heading"><h3>Выберите клиента</h3>
      <button type="button" class="button" onClick={create}><Plus size={16}/>Добавить клиента</button>
    </div>
    {clients.length ? <>
      <label class="doc-search"><Search size={16} aria-hidden="true"/>
        <input type="search" autoComplete="off" placeholder="Имя, название, адрес или УНП" aria-label="Поиск клиента"
          value={query} onInput={e => setQuery(e.currentTarget.value)} />
      </label>
      <ul class="doc-clients">{matches.map(({ id, profile: p }) =>
        <li key={id}><button type="button" onClick={() => choose(id)}>
          <strong>{p.name}{saved.includes(id) && <span class="doc-chip">Черновик</span>}</strong><small>{p.kind === 'company' ? 'Организация' : 'Физлицо'}
            {p.unp && ' · УНП ' + p.unp}{p.address && ' · ' + p.address}</small>
        </button></li>)}</ul>
      {!matches.length && <p class="muted">Клиент не найден.</p>}
    </> : <p class="muted">Добавьте первого клиента. Его профиль можно будет использовать в других заказах.</p>}
  </section>;
}

export function WorkshopSummary({ workshop, edit }: { workshop: Directory['workshop']; edit(): void }) {
  const w = workshop?.details;
  return <section class="owner-visit-box doc-stack" aria-label="Данные мастерской">
    <h3><Building2 size={17} aria-hidden="true"/> Мастерская</h3>
    {w ? <div><strong>{w.name}</strong><p>УНП {w.taxId}</p><p>{w.site}</p></div>
      : <p>Загрузите реквизиты из файла или заполните их вручную один раз.</p>}
    <button class="visit-text-action" type="button" onClick={edit}><Pencil size={15}/>
      {w ? 'Изменить реквизиты' : 'Заполнить реквизиты'}
    </button>
  </section>;
}

interface Props { client: Client; cancel(): void; reload(): void; deny(): void }
function useSave(onReload: () => void, deny: () => void, dirty: boolean) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const release = useOwnerOrderDraftGuard(dirty, busy);
  async function send(action: () => Promise<() => void>) {
    if (lock.current || conflict) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const finish = await action();
      release();
      finish();
    } catch (e) {
      if (accessDenied(e)) { deny(); return; }
      const code = (e as { code?: string }).code;
      setConflict(code === '40001');
      setError(code === '40001' ? 'Данные уже изменены. Загрузите сохранённую версию перед правкой.'
        : code === 'PRIVATE_INPUT' ? 'Уберите паспортные и банковские данные клиента. Введите их в разовые поля договора.'
        : code === '23503' ? 'Профиль используется в заказе. Его можно обновить в справочнике.'
        : code === '22023' ? 'Проверьте заполнение полей и УНП.'
        : 'Не удалось подтвердить сохранение. Проверьте подключение и повторите попытку.');
    } finally { lock.current = false; setBusy(false); }
  }
  const alert = error && <p role="alert">{error} {conflict &&
    <button type="button" class="visit-text-action" onClick={onReload}>Обновить данные</button>}</p>;
  return { send, busy, conflict, alert };
}

export function ClientForm({ client, customer, cancel, reload, deny, saved, allowDelete = true }: Props & {
  customer?: Customer; saved(result: Customer | null): void; allowDelete?: boolean;
}) {
  const [id] = useState(() => customer?.id ?? crypto.randomUUID());
  const original = customer?.profile ?? blankProfile;
  const [draft, setDraft] = useState(original);
  const { busy, conflict, send, alert } = useSave(reload, deny, JSON.stringify(draft) !== JSON.stringify(original));
  const person = draft.kind === 'person';
  function field(key: keyof Omit<ClientProfile, 'kind'>, label: string, hint?: string) {
    return <label key={key}>{label}<input required={key === 'name'} value={draft[key]} placeholder={hint}
      maxLength={key === 'unp' ? 9 : key === 'name' ? 240 : 400} pattern={key === 'unp' ? '[0-9A-Za-zА-Яа-я]{9}' : undefined}
      onInput={e => setDraft({ ...draft, [key]: e.currentTarget.value })} /></label>;
  }
  function save() {
    const next = { id, version: customer?.version ?? 0, profile: profileFields(draft) };
    void send(async () => {
      const version = await writeProfile(client, next);
      if (version !== next.version + 1) throw new Error();
      return () => saved({ ...next, version });
    });
  }
  function remove() {
    if (!customer || !window.confirm('Удалить профиль «' + original.name + '» и его черновики во всех заказах? Скачанные файлы останутся у вас.')) return;
    void send(async () => {
      await readRpc(client, 'garage_delete_document_client', { p_id: id, p_expected_version: customer.version });
      return () => saved(null);
    });
  }
  return <form class="doc-stack owner-visit-box" autoComplete="off" aria-label="Профиль клиента"
    onSubmit={e => { e.preventDefault(); save(); }}>
    <h3>{customer ? 'Профиль клиента' : 'Новый клиент'}</h3>
    <p class="muted">Паспорт, личный номер и банковские реквизиты вводятся отдельно в договоре.</p>
    <fieldset class="doc-grid" disabled={busy || conflict}>
      <label>Тип клиента<select value={draft.kind} disabled={!!customer}
        onChange={e => setDraft({ ...blankProfile, kind: e.currentTarget.value as ClientProfile['kind'] })}>
        <option value="person">Физическое лицо</option><option value="company">Организация</option>
      </select></label>
      {field('name', person ? 'ФИО клиента' : 'Название организации')}
      {field('address', person ? 'Адрес проживания' : 'Юридический адрес клиента')}
      {!person && <>
        {field('unp', 'УНП клиента')}
        {field('postal', 'Почтовый адрес')}
        {field('representative', 'Представитель в родительном падеже', 'Должность и ФИО')}
        {field('basis', 'Основание полномочий', 'Устава')}
      </>}
      {field('signature', 'Фамилия и инициалы для подписи')}
    </fieldset>
    {alert}
    <div class="doc-actions">
      {customer && allowDelete && <button class="visit-text-action doc-delete" type="button" disabled={busy || conflict}
        onClick={remove}><Trash2 size={15}/>Удалить профиль</button>}
      <button type="button" class="button" disabled={busy} onClick={cancel}>Отмена</button>
      <button class="button button-primary" disabled={busy || conflict || !draft.name.trim()} type="submit">Сохранить профиль</button>
    </div>
  </form>;
}

const workshopSections: [string, (keyof Workshop)[]][] = [
  ['Организация', ['name', 'fullName', 'taxId', 'city', 'address', 'site']],
  ['Банковские реквизиты', ['account', 'bic', 'bank', 'bankAddress']],
  ['Контакты', ['phone', 'email']],
  ['Подписант', ['title', 'representative', 'basis', 'signature']],
];
const optionalWorkshop = new Set(['phone', 'email', 'bankAddress']);
export function WorkshopForm({ client, current, cancel, reload, deny, saved }: Props & {
  current: Directory['workshop']; saved(result: NonNullable<Directory['workshop']>): void;
}) {
  const original = current?.details ?? emptyWorkshop;
  const [draft, setDraft] = useState(original);
  const [reading, setReading] = useState(false);
  const [importState, setImportState] = useState<'idle' | 'invalid' | 'loaded'>('idle');
  const picker = useRef<HTMLInputElement>(null);
  const { busy, conflict, send, alert } = useSave(reload, deny, JSON.stringify(draft) !== JSON.stringify(original));
  async function load(file: File) {
    setReading(true); setImportState('idle');
    try {
      if (file.size > 64 * 1024) throw new Error();
      const details = workshopFields(JSON.parse(await file.text()));
      setDraft(details); setImportState('loaded');
    } catch { setImportState('invalid'); }
    finally { setReading(false); }
  }
  function save() {
    const previous = current?.version ?? 0;
    void send(async () => {
      const details = workshopFields(draft);
      const version = await writeWorkshop(client, previous, details);
      if (version !== previous + 1) throw new Error();
      return () => saved({ version, details });
    });
  }
  return <form class="doc-stack owner-visit-box" autoComplete="off" aria-label="Реквизиты мастерской"
    onSubmit={e => { e.preventDefault(); save(); }}>
    <h3>Реквизиты мастерской</h3>
    <p class="muted">Эти данные попадут в новые договоры, счета и заказ-наряды. У актов свой шаблон.</p>
    <fieldset class="doc-stack" disabled={busy || conflict || reading}>
      <div class="doc-import">
        <input ref={picker} type="file" hidden aria-label="Заполнить из файла Garage" accept=".json,application/json" onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (file) void load(file);
        }}/>
        <button type="button" class="button" onClick={() => picker.current?.click()}><Upload size={15}/>Загрузить из файла</button>
        {importState === 'invalid' ? <p role="alert">Выберите файл JSON с реквизитами мастерской. Проверьте состав полей.</p>
          : <p class="muted" role="status">{importState === 'loaded' ? 'Поля заполнены из файла. Проверьте данные и сохраните их.'
            : 'Выберите файл Garage с реквизитами мастерской в формате JSON или заполните поля вручную.'}</p>}
      </div>
      {workshopSections.map(([title, keys]) =>
        <section key={title} class="doc-stack doc-rule"><h4>{title}</h4>
          <div class="doc-grid doc-workshop-fields">{keys.map(key =>
            <label key={key}>{workshopLabels[key]}
              <input value={draft[key]} type={key === 'email' ? 'email' : 'text'} maxLength={400}
                required={!optionalWorkshop.has(key)} pattern={key === 'taxId' ? '[0-9A-Za-zА-Яа-я]{9}' : undefined}
                onInput={e => setDraft({ ...draft, [key]: e.currentTarget.value })}/>
            </label>)}</div>
        </section>)}
    </fieldset>
    {alert}
    <div class="doc-actions">
      <button class="button" type="button" disabled={busy} onClick={cancel}>Отмена</button>
      <button class="button button-primary" type="submit" disabled={busy || conflict || reading}>Сохранить реквизиты</button>
    </div>
  </form>;
}
