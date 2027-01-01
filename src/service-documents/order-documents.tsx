import { Building2, Pencil, Users } from 'lucide-preact';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { mayLeaveOwnerOrderDraft } from '../owner-order-draft-guard';
import type { Client } from '../workspace-types';
import { readRpc } from '../workspace-rpc';
import { accessDenied } from '../workspace-resource';
import { ClientForm, CustomerPicker, WorkshopForm, WorkshopSummary } from './directory';
import { DocumentForm } from './document-form';
import { documentLabels, type DocumentKind, type DocumentOrder } from './order';
import { readDirectory, type Directory } from './profiles';
import './documents.css';

interface Props {
  client: Client;
  order: DocumentOrder;
  active: boolean;
  children?: ComponentChildren;
  loading?: boolean;
  priceError?: boolean;
  retryPrices?(): void;
}

export function OrderDocuments({ client, order, active, children, loading, priceError, retryPrices }: Props) {
  const [kind, setKind] = useState<DocumentKind | 'act'>(children ? 'act' : 'contract');
  const [settings, setSettings] = useState(false);
  const showingAct = children && kind === 'act' && !settings;
  const [chosen, setChosen] = useState(order.customerId ?? '');
  function show(next: DocumentKind | 'act', workshop = false) {
    if (kind === next && settings === workshop || !mayLeaveOwnerOrderDraft()) return;
    setKind(next);
    setSettings(workshop);
  }
  return <>
    <div class="doc-bar">
      <div role="group" aria-label="Вид документа">
        {children && <button type="button" aria-pressed={!!showingAct} onClick={() => show('act')}>Акт</button>}
        {(Object.keys(documentLabels) as DocumentKind[]).map(key => <button key={key} type="button"
          aria-pressed={!settings && key === kind} onClick={() => show(key)}>{documentLabels[key]}</button>)}
      </div>
      <button class="visit-text-action" type="button" aria-pressed={settings}
        onClick={() => show(kind, !settings)}><Building2 size={16}/>Реквизиты мастерской</button>
    </div>
    {showingAct ? children : active && <Profiles client={client} order={order} kind={kind === 'act' ? 'contract' : kind}
      chosen={order.customerId ?? chosen} choose={setChosen} settings={settings} setSettings={setSettings} loading={loading} priceError={priceError} retryPrices={retryPrices}/>}
  </>;
}

function Profiles({ client, order, kind, settings, setSettings, chosen, choose, loading, priceError, retryPrices }:
  Pick<Props, 'client' | 'order' | 'loading' | 'priceError' | 'retryPrices'> & {
    kind: DocumentKind; settings: boolean; setSettings(next: boolean): void;
    chosen: string; choose(id: string): void;
  }) {
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [action, setAction] = useState<'new' | 'edit' | null>(null);
  const [status, setStatus] = useState('');
  const [savedClients, setSavedClients] = useState<string[]>([]);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  function deny() {
    setSavedClients([]); setAction(null); setDirectory(null); setStatus(''); choose('');
    setError('Доступ к справочнику закрыт. Войдите как владелец.');
  }
  useEffect(() => {
    let live = true;
    setError('');
    readDirectory(client).then(data => { if (live) setDirectory(data); }).catch(e => {
      if (!live) return;
      if (accessDenied(e)) deny();
      else setError('Не удалось загрузить справочник клиентов и реквизиты мастерской.');
    });
    return () => { live = false; };
  }, [client, retry]);
  function reload() {
    setDirectory(null); setAction(null); setStatus(''); setRetry(n => n + 1);
  }
  useEffect(() => { setStatus(''); setAction(null); }, [kind]);
  useEffect(() => { if (settings) setAction(null); }, [settings]);
  useEffect(() => {
    if (chosen || settings || !directory) return;
    let live = true;
    setSavedClients([]);
    readRpc<string[]>(client, 'garage_document_editor', {
      p_order_id: order.id, p_custom: order.custom, p_id: null, p_kind: kind,
    }).then(ids => { if (live && Array.isArray(ids)) setSavedClients(ids); })
      .catch(e => { if (live && accessDenied(e)) deny(); });
    return () => { live = false; };
  }, [client, directory, kind, order.id, order.custom, chosen, settings]);
  if (!directory) return error ? <p role="alert">{error}{' '}
    <button class="visit-text-action" type="button" onClick={reload}>Повторить загрузку</button>
  </p> : <p role="status">Загружаем реквизиты…</p>;

  const { clients, workshop } = directory;
  const customer = clients.find(entry => entry.id === chosen);
  function select(id: string) { setStatus(''); setAction(null); choose(id); }
  if (settings) return <WorkshopForm current={workshop} client={client} cancel={() => setSettings(false)} reload={reload} deny={deny}
    saved={value => {
      setDirectory({ clients, workshop: value }); setStatus('Реквизиты мастерской сохранены.'); setSettings(false);
    }}/>;
  return <div class={customer && !action ? 'doc-space' : 'owner-visit-split doc-space'}>
    <div class="owner-visit-main">
      {status && <p class="doc-success" role="status">{status}</p>}
      {action ? <ClientForm key={action} client={client} customer={action === 'edit' ? customer : undefined} allowDelete={!order.customerId}
        cancel={() => setAction(null)} reload={reload} deny={deny} saved={result => {
          const updated = clients.filter(row => row.id !== (result?.id ?? chosen));
          if (result) updated.unshift(result);
          setDirectory({ workshop, clients: updated }); select(result?.id ?? '');
          setStatus(result ? 'Профиль клиента сохранён.' : 'Профиль удалён.');
        }}/> : customer ? <section class="doc-stack" aria-label="Документ для клиента">
        <div class="order-scope-heading doc-customer">
          <div><small>Заказчик</small><strong>{customer.profile.name}</strong>
            <p class="muted">{customer.profile.address}</p></div>
          <div class="doc-actions">
            <button type="button" class="visit-text-action" onClick={() => { if (mayLeaveOwnerOrderDraft()) { setStatus(''); setAction('edit'); } }}>
              <Pencil size={14}/>Изменить профиль
            </button>
            {!order.customerId && <button type="button" class="visit-text-action" onClick={() => { if (mayLeaveOwnerOrderDraft()) select(''); }}><Users size={15}/>Сменить клиента</button>}
          </div>
        </div>
        {!workshop ? <button class="button button-primary" type="button" onClick={() => setSettings(true)}>Заполнить реквизиты мастерской</button>
          : kind !== 'contract' && loading ? <p role="status">{priceError ? <>
            Не удалось загрузить цены. <button class="visit-text-action" type="button" onClick={retryPrices}>Повторить загрузку цен</button>
          </> : 'Загружаем цены…'}</p>
          : <DocumentForm key={kind + customer.id} client={client}
              order={order} kind={kind} customer={customer} workshop={workshop} deny={deny}
              priceError={kind !== 'contract' && priceError} retryPrices={retryPrices} updateDirectory={setDirectory}/>}
      </section> : order.customerId ? <p>Профиль заказчика недоступен. Проверьте заказчика в заказе.</p>
        : <CustomerPicker clients={clients} saved={savedClients} choose={select} create={() => { setStatus(''); setAction('new'); }}/>}
    </div>
    {(!customer || action) && <aside class="owner-visit-aside">
      <WorkshopSummary workshop={workshop} edit={() => { if (mayLeaveOwnerOrderDraft()) setSettings(true); }}/>
    </aside>}
  </div>;
}
