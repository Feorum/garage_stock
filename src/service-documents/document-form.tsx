import { Download, Eye, FilePenLine, Pencil, Save } from 'lucide-preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { downloadOffice } from '../download-office';
import { useOwnerOrderDraftGuard } from '../owner-order-draft-guard';
import { accessDenied } from '../workspace-resource';
import type { Client } from '../workspace-types';
import { DocumentFields, TemplateFields } from './document-fields';
import { DocumentPaper } from './document-paper';
import { BillEditor, Comparison } from './line-editor';
import { defaultNumber, DocumentIssue, initialDraft, validateDocument, type Draft } from './model';
import { checkedReads, documentLabels, orderStillCurrent, readVisit } from './order';
import { readDirectory, type Directory, type Once } from './profiles';
import {
  latestTemplate, readEditor, refreshValues, restore, saveDraft, saveTemplate,
  type Context, type SavedEditor, type Values,
} from './drafts';
import type { ContractTemplate } from './document-text';

interface Props extends Context {
  client: Client;
  priceError?: boolean;
  retryPrices?(): void;
  updateDirectory(directory: Directory): void;
  deny(): void;
}
interface Loaded { editor: SavedEditor; original: Values; ctx: Context }

export function DocumentForm(props: Props) {
  const { client, order, customer, kind, workshop, deny } = props;
  const [loaded, setLoaded] = useState<Loaded>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    const ctx = { order, customer, kind, workshop };
    setError(false);
    readEditor(client, ctx).then(editor => {
      if (live) setLoaded({ editor, original: restore(ctx, editor), ctx });
    }).catch(reason => {
      if (!live) return;
      if (accessDenied(reason)) deny();
      else setError(true);
    });
    return () => { live = false; };
  }, [client, order.id, order.custom, customer.id, kind, retry]);
  if (!loaded) return error ? <p role="alert">Не удалось загрузить документ.{' '}
    <button class="visit-text-action" type="button" onClick={() => setRetry(n => n + 1)}>Повторить загрузку</button>
  </p> : <p role="status">Загружаем документ…</p>;
  return <Editor {...props} loaded={loaded}/>;
}

const emptyOnce: Once = { passport: '', personalId: '', bankLines: '' };
function editable({ draft, customer, workshop, template }: Values) {
  const { confirmed, reviewed, inspected, ...fields } = draft;
  return JSON.stringify([fields, customer, workshop, template.version]);
}

function Editor({ order, client, kind, loaded, updateDirectory, deny, priceError, retryPrices }: Props & { loaded: Loaded }) {
  const [ctx, setContext] = useState(loaded.ctx);
  const [saved, setSaved] = useState(loaded.editor);
  const stamp = saved.source;
  const [lastParent, setLastParent] = useState(() => JSON.stringify(loaded.ctx.order));
  const [values, setValues] = useState(loaded.original);
  const [baseline, setBaseline] = useState(() => editable(loaded.original));
  const [workingTemplate, setWorkingTemplate] = useState<ContractTemplate | null>(null);
  const [preview, setPreview] = useState(false);
  // One-use inputs are never part of Values, a template or the comparison key.
  const [once, setOnce] = useState(emptyOnce);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [conflict, setConflict] = useState(false);
  const [unreviewed, setUnreviewed] = useState(() => {
    const p = saved.payload;
    return !!p && (p.source !== stamp || p.clientVersion !== ctx.customer.version || p.shopVersion !== ctx.workshop.version);
  });
  const latest = latestTemplate(ctx, saved);
  const templateDirty = !!workingTemplate && JSON.stringify(workingTemplate) !== JSON.stringify(latest.body);
  const dirty = editable(values) !== baseline;
  useOwnerOrderDraftGuard(dirty || templateDirty, busy);

  const latestParent = useRef(order);
  latestParent.current = order;
  const changed = kind !== 'contract' && lastParent !== JSON.stringify(order) && JSON.stringify(ctx.order) !== JSON.stringify(order);
  const stale = useRef(false);
  if (changed) stale.current = true;
  const priceUnavailable = useRef(priceError);
  priceUnavailable.current = priceError;
  const blocked = stale.current || conflict || unreviewed || priceError;
  const generation = useRef(0);
  const lock = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const contract = kind === 'contract';
  const company = ctx.customer.profile.kind === 'company';
  const { draft, template, customer, workshop } = values;
  const data = { draft, order: ctx.order, profile: customer, workshop, once, template: template.body };
  const title = documentLabels[kind] + (contract ? company ? ' с организацией' : ' с физическим лицом' : '');

  useLayoutEffect(() => {
    function clear() {
      ++generation.current; setOnce(emptyOnce);
      setValues(prev => ({ ...prev, draft: { ...prev.draft, confirmed: false, reviewed: undefined } }));
    }
    function resume() { lock.current = false; setBusy(false); }
    window.addEventListener('pageshow', resume);
    window.addEventListener('pagehide', clear);
    return () => {
      ++generation.current;
      window.removeEventListener('pagehide', clear);
      window.removeEventListener('pageshow', resume);
    };
  }, []);

  function revise(update: Partial<Values>, patch: Partial<Draft> = {}) {
    if (lock.current) return;
    if (patch.date && contract) {
      if (draft.number === defaultNumber(draft.date)) patch.number = defaultNumber(patch.date);
      if (draft.endDate === draft.date.slice(0, 4) + '-12-31') patch.endDate = patch.date.slice(0, 4) + '-12-31';
    }
    if (patch.date && kind === 'workOrder' && draft.endDate === draft.date) patch.endDate = patch.date;
    setValues({ ...values, ...update, draft: { ...draft, reviewed: undefined, confirmed: false, ...patch } });
    setError(''); setMessage('');
  }
  const change = (patch: Partial<Draft>) => revise({}, patch);

  function conflictNotice() {
    setOnce(emptyOnce); setConflict(true); setError('');
    requestAnimationFrame(() => form.current?.querySelector('[role=alert]')?.scrollIntoView({ block: 'center' }));
    setValues(previous => ({ ...previous, draft: { ...previous.draft, confirmed: false, reviewed: undefined } }));
  }

  async function checkSources(includeRevision: boolean) {
    const [directory, current, other] = await checkedReads([
      readDirectory(client), orderStillCurrent(client, ctx.order, kind), includeRevision ? readEditor(client, ctx) : null,
    ]);
    const active = directory.clients.find(row => row.id === ctx.customer.id);
    // A saved contract stays on its pinned revision. New or explicitly
    // updated contracts must still refer to the current template.
    const pinned = saved.payload?.templateVersion === template.version;
    if (priceUnavailable.current) throw new Error('Unable to verify prices');
    return !stale.current && current && active?.version === ctx.customer.version &&
      directory.workshop?.version === ctx.workshop.version && (!other || (other.source === stamp && other.version === saved.version &&
        (!contract || pinned || (other.latest?.version ?? 0) === template.version)));
  }

  async function refresh() {
    if (lock.current) return;
    lock.current = true;
    const token = ++generation.current;
    setBusy(true); setError(''); setMessage(''); setOnce(emptyOnce);
    try {
      const [directory, fresh, other] = await checkedReads([
        readDirectory(client), readVisit(client, ctx.order, kind), readEditor(client, ctx),
      ]);
      if (token !== generation.current) return;
      const found = directory.clients.find(row => row.id === ctx.customer.id);
      if (!fresh || !found || !directory.workshop || found.profile.kind !== ctx.customer.profile.kind) {
        deny(); return;
      }
      const next = { kind, order: fresh, customer: found, workshop: directory.workshop };
      const peer = other.version !== saved.version;
      if ((peer || templateDirty) && !window.confirm(peer
        ? 'Черновик сохранён в другой вкладке. Открыть его вместо правок на экране?'
        : 'Открыть актуальную редакцию шаблона? Несохранённые изменения текста будут потеряны.')) return;
      const updated = peer ? restore(next, other) : refreshValues(ctx, next, values, other);
      setLastParent(JSON.stringify(latestParent.current));
      setContext(next); setSaved(other); setValues(updated);
      setBaseline(peer ? editable(updated) : '');
      setUnreviewed(!peer || !!other.payload && (other.payload.source !== other.source ||
        other.payload.clientVersion !== found.version || other.payload.shopVersion !== directory.workshop.version));
      setWorkingTemplate(null); setPreview(false); setConflict(false); stale.current = false;
      updateDirectory(directory);
      requestAnimationFrame(() => form.current?.scrollIntoView({ block: 'start' }));
    } catch (reason) {
      if (token !== generation.current) return;
      if (accessDenied(reason)) deny();
      else setError('Не удалось обновить данные. Правки на экране сохранены до выхода из редактора.');
    } finally {
      if (token === generation.current) { lock.current = false; setBusy(false); }
    }
  }

  async function run(action: 'save' | 'download' | 'template') {
    if (lock.current || (blocked && action !== 'template')) return;
    lock.current = true;
    const token = ++generation.current;
    const alive = () => generation.current === token;
    setBusy(true); setError(''); setMessage('');
    try {
      if (action === 'template' && workingTemplate) {
        const revision = await saveTemplate(client, ctx.customer.profile.kind, latest.version, workingTemplate);
        if (!alive()) return;
        setSaved({ ...saved, latest: revision });
        const updated = { ...values, template: revision };
        setValues(updated);
        if (!saved.version && !dirty) setBaseline(editable(updated));
        setWorkingTemplate(null);
        setMessage('Шаблон сохранён для новых договоров этого типа.');
        return;
      }
      if (action === 'save') {
        if (!await checkSources(false)) { if (alive()) conflictNotice(); return; }
        if (!alive()) return;
        const result = await saveDraft(client, ctx, values, stamp, saved.version);
        if (!alive()) return;
        setSaved({ ...saved, ...result, pinned: template.version ? template : null });
        setBaseline(editable(values));
        setValues({ ...values, draft: { ...draft, confirmed: false, reviewed: undefined } });
        setMessage('Черновик сохранён.');
        return;
      }
      validateDocument(data);
      const generator = await import('./export');
      if (!alive()) return;
      const file = await generator.makeDocument(data);
      if (!alive()) return;
      const current = await checkSources(true);
      if (!alive()) return;
      if (!current || stale.current) { conflictNotice(); return; }
      downloadOffice(file.bytes, file.filename);
      setOnce(emptyOnce);
      setValues({ ...values, draft: { ...draft, confirmed: false, reviewed: undefined } });
      setMessage(contract ? 'Договор подготовлен. Разовые поля очищены.' : 'Файл подготовлен.');
    } catch (reason) {
      if (!alive()) return;
      if (accessDenied(reason)) { setOnce(emptyOnce); deny(); return; }
      const code = (reason as { code?: string }).code;
      if (code === '40001') { conflictNotice(); return; }
      if (action === 'download' && !contract) {
        requestAnimationFrame(() => form.current?.querySelector('.doc-comparison')?.scrollIntoView({ block: 'center' }));
      }
      setError(reason instanceof DocumentIssue ? reason.message :
        code === '55P03' ? 'Заказ сейчас редактируется. Ваши правки на экране. Повторите сохранение через несколько секунд.' :
        code === '22023' ? 'Проверьте данные документа. Разовые реквизиты нельзя сохранять.' :
        action === 'download' ? 'Не удалось подготовить файл. Проверьте подключение и повторите попытку.' :
        'Сохранение не подтверждено. Повторите попытку с теми же данными.');
    } finally {
      if (alive()) { lock.current = false; setBusy(false); }
    }
  }

  function focusPaper(selector = '.document-paper') {
    requestAnimationFrame(() => form.current?.querySelector(selector)?.scrollIntoView({ block: 'start' }));
  }
  function editTemplate() {
    focusPaper('.doc-template');
    setOnce(emptyOnce); setPreview(false); setError(''); setMessage('');
    setWorkingTemplate(latest.body);
  }
  function cancelTemplate() {
    if (templateDirty && !window.confirm('Выйти без сохранения изменений шаблона?')) return;
    setWorkingTemplate(null); setError('');
  }

  const actionButtons = workingTemplate ? <>
    <button type="button" class="button" onClick={cancelTemplate}>Отмена</button>
    <button type="button" class="button button-primary" disabled={!templateDirty || conflict}
      onClick={() => void run('template')}><Save size={16}/>Сохранить шаблон</button>
  </> : <>
    <button type="button" class="button" disabled={blocked || (saved.version > 0 && !dirty)}
      onClick={() => void run('save')}><Save size={16}/>Сохранить черновик</button>
    <button type="submit" class="button button-primary" disabled={blocked}><Download size={16}/>
      {kind === 'workOrder' ? 'Скачать Excel' : 'Скачать Word'}
    </button>
  </>;

  return <form ref={form} class="doc-editor" autoComplete="off" aria-label={title} noValidate
    onSubmit={e => { e.preventDefault(); if (!workingTemplate) void run('download'); }}>
    <fieldset disabled={busy}>
      <div class="doc-controls">
        <div><h3>{workingTemplate ? 'Изменение шаблона' : title}</h3>
          <small>{workingTemplate ? (templateDirty ? 'Есть несохранённые изменения шаблона' : 'Постоянный текст')
            : dirty ? 'Есть несохранённые изменения' : saved.version ? 'Сохранённый черновик' : 'Новый документ'}</small>
        </div>
        <div class="doc-actions">
          {contract && !workingTemplate && <button class="visit-text-action" type="button" disabled={conflict}
            onClick={editTemplate}><FilePenLine size={16}/>Изменить шаблон</button>}
          {!workingTemplate && <button type="button" class="button" aria-pressed={preview} onClick={() => { setPreview(!preview); focusPaper(); }}>
            {preview ? <><Pencil size={16}/>Редактировать</> : <><Eye size={16}/>Предпросмотр</>}
          </button>}
        </div>
      </div>
      {!workingTemplate && contract && latest.version !== template.version && <div class="doc-caution">
        <span>В черновике прежняя редакция договора. Доступна редакция {latest.version}.</span>
        <button type="button" class="visit-text-action" onClick={() => revise({ template: latest })}>Применить новый шаблон</button>
      </div>}
      {priceError && <div class="doc-caution" role="alert">
        Цены не обновились. Правки на экране сохранены до выхода из редактора.
        <button type="button" class="button" onClick={retryPrices}>Повторить загрузку цен</button>
      </div>}
      {unreviewed && !workingTemplate && <div class="doc-caution" role="alert">
        <span>После сохранения изменились данные заказа или сторон. Проверьте строки и реквизиты.</span>
        <button type="button" class="button" onClick={() => { setUnreviewed(false); setBaseline(''); change({}); }}>Оставить правки</button>
        <button type="button" class="button" onClick={() => {
          if (!window.confirm('Заменить текущие правки свежими данными заказа и сторон?')) return;
          setUnreviewed(false); setBaseline(''); setOnce(emptyOnce);
          setValues({ draft: initialDraft(ctx.order, kind), template, customer: ctx.customer.profile, workshop: ctx.workshop.details });
        }}>Заполнить заново</button>
      </div>}
      <div class={preview ? 'doc-preview' : 'doc-columns'}>
        {workingTemplate ? <TemplateFields company={company} latest={latest} value={workingTemplate}
          edit={next => { setWorkingTemplate(next); setError(''); }}/> : !preview &&
          <DocumentFields context={ctx} values={values} change={change}
            parties={patch => revise(patch)} once={once} setOnce={next => { setOnce(next); setError(''); setMessage(''); }}/>}
        <div class="paper-column">
          <DocumentPaper context={ctx} data={workingTemplate ? { ...data, template: workingTemplate, once: emptyOnce } : data}
            preview={preview || !!workingTemplate} template={!!workingTemplate}/>
          {!preview && !contract && <BillEditor order={ctx.order} draft={draft} change={change}/>}
        </div>
      </div>
      {!contract && <Comparison order={ctx.order} draft={draft} change={change}/>}
      {(conflict || stale.current) && <div class="doc-caution" role="alert">
        Данные заказа, клиента, шаблона или черновика изменились. Проверьте сохранённую версию.
        <button type="button" class="button" onClick={() => void refresh()}>Обновить данные</button>
      </div>}
      <div class="doc-download">
        {error ? <p role="alert">{error}</p> : (busy || message)
          ? <p role="status" class="doc-success">{busy ? 'Проверяем данные…' : message}</p>
          : <small>{workingTemplate ? 'Изменится постоянный текст договоров этого типа.'
            : 'Скачивание не сохраняет правки и не меняет заказ, акт или оплату.'}</small>}
        <div class="doc-actions">{actionButtons}</div>
      </div>
    </fieldset>
  </form>;
}
