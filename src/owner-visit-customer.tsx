import { useEffect, useRef, useState } from 'preact/hooks';
import { ClientForm } from './service-documents/directory';
import { readDirectory, type Customer } from './service-documents/profiles';
import type { Client } from './workspace-types';

export function OwnerVisitCustomer({ client, id }: { client: Client; id: string }) {
  const [customer, setCustomer] = useState<Customer>();
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [editing, setEditing] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const request = useRef(0);

  async function load() {
    const token = ++request.current;
    try {
      const directory = await readDirectory(client);
      if (token !== request.current) return;
      setCustomer(directory.clients.find(item => item.id === id));
      setState('ready');
    } catch (reason) {
      if (token === request.current) {
        setCustomer(undefined);
        setState('error');
      }
      throw reason;
    }
  }
  useEffect(() => {
    void load().catch(() => {});
    return () => { request.current += 1; };
  }, [client, id, attempt]);

  if (editing && customer) return <ClientForm key={customer.version} client={client} customer={customer} allowDelete={false}
    cancel={() => setEditing(false)} reload={load} deny={() => { setEditing(false); setCustomer(undefined); setState('error'); }}
    saved={updated => {
      if (updated) setCustomer(updated);
      setEditing(false);
    }} />;
  return <section class="owner-visit-box" aria-label="Заказчик">
    <h3>Заказчик</h3>
    {state === 'loading' ? <p role="status">Загружаем профиль…</p> : state === 'error'
      ? <button class="button" type="button" onClick={() => { setState('loading'); setAttempt(value => value + 1); }}>Повторить загрузку профиля</button>
      : customer ? <>
        <p>{customer.profile.name}</p>
        <button class="button" type="button" onClick={() => setEditing(true)}>Профиль заказчика</button>
      </> : <p>Профиль недоступен</p>}
  </section>;
}
