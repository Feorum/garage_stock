import { Camera, ChevronLeft, ChevronRight, ImagePlus, RefreshCw } from 'lucide-preact';
import { IconButton, Modal, PanelActions } from './interface';
import { useEffect, useRef, useState } from 'preact/hooks';
import './order-photos.css';
import { instantLabel } from './shift-model';
import type { Client } from './workspace-types';

const bucket = 'garage-order-photos';
const formats = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/avif', 'avif']]);
const maxBytes = 20 * 1024 * 1024;
const pageSize = 50;
type Photo = { name: string; created_at: string };

function PhotoThumbnail({ client, path }: { client: Client; path: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState('');
  useEffect(() => {
    let alive = true;
    let photoUrl = '';
    async function load() {
      try {
        const { data, error } = await client.storage.from(bucket).download(path);
        if (!error && data && alive) {
          photoUrl = URL.createObjectURL(data);
          setUrl(photoUrl);
        }
      } catch {
        // The large image can still be requested manually.
      }
    }
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void load();
    });
    if (box.current) observer.observe(box.current);
    return () => {
      alive = false;
      observer.disconnect();
      if (photoUrl) URL.revokeObjectURL(photoUrl);
    };
  }, [client, path]);
  return <span class="visit-photo-thumbnail" ref={box}>
    {url ? <img src={url} alt="" onError={() => setUrl('')} /> : <Camera size={24} aria-hidden="true" />}
  </span>;
}

export function OrderPhotos({ client, orderId, custom = false, upload = false, offline = false, initialLoad = false, gallery = false, onCount }: {
  client: Client; orderId: string; custom?: boolean; upload?: boolean; offline?: boolean; initialLoad?: boolean;
  gallery?: boolean; onCount?: (count: number | undefined) => void;
}) {
  const folder = custom ? 'custom/' + orderId : orderId;
  const [files, setFiles] = useState<Photo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  const [preview, setPreview] = useState('');
  const [selected, setSelected] = useState<string>();
  const selection = useRef<string>();
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  const active = useRef(true);
  const running = useRef(false);
  const offset = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const draft = useRef<{ file: File; name: string } | null>(null);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  async function run(action: () => Promise<void>, error: string) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailed(false);
    setMessage('');
    try { await action(); }
    catch {
      if (active.current) { setFailed(true); setMessage(error); }
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function list(append = false) {
    const start = append ? offset.current : 0;
    const { data, error } = await client.storage.from(bucket).list(folder, {
      limit: pageSize, offset: start, sortBy: { column: 'created_at', order: 'desc' },
    });
    if (error) throw error;
    if (!active.current) return;
    offset.current = start + data.length;
    const next = append ? [...(files || []), ...data] : data;
    setFiles([...new Map(next.map(photo => [photo.name, photo])).values()]);
    setMore(data.length === pageSize);
    onCount?.(data.length === pageSize ? undefined : new Set(next.map(photo => photo.name)).size);
  }
  function load(append = false) {
    setPreview('');
    void run(() => list(append), 'Не удалось загрузить список фотографий. Проверьте подключение и доступ к заказу.');
  }
  useEffect(() => {
    if (initialLoad && !offline) load();
  }, [initialLoad, offline, client, folder]);
  async function save() {
    const pending = draft.current;
    if (!pending || !upload) return;
    const store = client.storage.from(bucket);
    const { error } = await store.upload(folder + '/' + pending.name, pending.file, {
      contentType: pending.file.type, cacheControl: '0', upsert: false,
    });
    if (error) {
      // A retry following a lost reply may find the original immutable upload.
      const existing = await store.list(folder, { search: pending.name, limit: 1 });
      if (existing.error || !existing.data?.some(photo => photo.name === pending.name)) throw error;
    }
    draft.current = null;
    if (!active.current) return;
    try {
      await list();
      if (active.current) setMessage('Фото прикреплено.');
    } catch {
      if (active.current) { setFiles(null); setMessage('Фото прикреплено. Откройте список ещё раз.'); }
    }
  }
  function send() {
    void run(save, 'Не удалось подтвердить загрузку. Проверьте подключение и доступ к заказу.');
  }
  function pick(file?: File) {
    if (!file) return;
    const ext = formats.get(file.type);
    draft.current = null;
    if (!ext || !file.size || file.size > maxBytes) {
      setFailed(true);
      setMessage('Выберите фото JPEG, PNG, WebP или AVIF размером до 20 МБ.');
      return;
    }
    draft.current = { file, name: crypto.randomUUID() + '.' + ext };
    setPreview('');
    send();
  }
  function open(photo: Photo) {
    if (running.current) return;
    if (gallery) { selection.current = photo.name; setSelected(photo.name); }
    setPreview('');
    void run(async () => {
      // Authenticated download applies current order visibility on every opening.
      const { data, error } = await client.storage.from(bucket).download(folder + '/' + photo.name);
      if (error) throw error;
      if (active.current && (!gallery || selection.current === photo.name)) setPreview(URL.createObjectURL(data));
    }, 'Не удалось открыть фото. Проверьте подключение и доступ к заказу.');
  }
  const disabled = offline || busy;
  const position = files?.findIndex(photo => photo.name === selected) ?? -1;
  const selectedPhoto = position < 0 ? undefined : files?.[position];
  const dismiss = () => { selection.current = undefined; setSelected(undefined); setPreview(''); };
  function adjacent(direction: -1 | 1) {
    const next = position >= 0 ? files?.[position + direction] : undefined;
    if (next) open(next);
  }
  return <section class={'order-photos' + (gallery ? ' owner-visit-gallery' : '')} aria-label="Фотопротокол">
    <div class="order-photo-heading">
      <h3>{gallery ? 'Фото к заказу' : 'Фотопротокол'}
        {gallery && files && !more && <span class="visit-count">{files.length}</span>}
      </h3>
      <div class="button-row">
        {upload && <>
          <input hidden ref={input} type="file" accept={[...formats.keys()].join(',')}
            aria-label="Файл фотографии" onChange={e => {
              const file = e.currentTarget.files?.[0];
              e.currentTarget.value = '';
              pick(file);
            }} />
          <button type="button" class={gallery ? 'button button-primary' : 'button'} disabled={disabled}
            onClick={() => input.current?.click()}>
            {gallery ? <><ImagePlus size={16} aria-hidden="true" />Добавить фото</> : 'Прикрепить фото'}
          </button>
        </>}
        {gallery && files && !failed && <IconButton icon={RefreshCw} label="Обновить фотографии"
          disabled={disabled} onClick={() => load()} />}
        {(!gallery || failed || !files) && <button type="button" class="button" disabled={disabled} onClick={() => load()}>
          {files ? 'Обновить фотографии' : 'Показать фотографии'}
        </button>}
      </div>
    </div>
    {busy && !selected && <p role="status">Загрузка…</p>}
    {message && !selected && <p role={failed ? 'alert' : 'status'}>{message}{' '}
      {failed && upload && draft.current && <button type="button" class="button" disabled={disabled} onClick={send}>Повторить загрузку</button>}
    </p>}
    {files && (files.length ? <ul class="photo-list" role="list">{files.map((photo, index) => <li key={photo.name}>
      <button class={gallery ? 'visit-photo-tile' : 'button'} type="button" disabled={disabled} onClick={() => open(photo)}>
        {gallery ? <>
          <PhotoThumbnail client={client} path={folder + '/' + photo.name} />
          <span class="visit-photo-caption"><strong>Фото {index + 1}</strong> <time dateTime={photo.created_at}>{instantLabel(photo.created_at)}</time></span>
        </> : <>Фото {index + 1} · {instantLabel(photo.created_at)}</>}
      </button>
    </li>)}</ul> : <p>Фотографий пока нет.</p>)}
    {files && more && <button type="button" class="button" disabled={disabled} onClick={() => load(true)}>Ещё фотографии</button>}
    {gallery && upload && <p class="field-hint">JPEG, PNG, WebP или AVIF · до 20 МБ</p>}
    {gallery && selectedPhoto && <Modal title={'Фото ' + (position + 1)} className="owner-photo-viewer" dismiss={dismiss}>
      <div onKeyDown={event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          adjacent(event.key === 'ArrowLeft' ? -1 : 1);
        }
      }}>
        <header class="order-photo-heading">
          <h3 data-panel-start tabIndex={-1}>Фото {position + 1}</h3>
          <PanelActions close={dismiss} closeLabel="Закрыть фото" />
        </header>
        {preview && <figure class="photo-preview">
          <img src={preview} alt="Фотография автомобиля по заказу" />
          <figcaption><time dateTime={selectedPhoto.created_at}>{instantLabel(selectedPhoto.created_at)}</time></figcaption>
        </figure>}
        {busy && <p role="status">Загрузка…</p>}
        {message && <p role={failed ? 'alert' : 'status'}>{message}</p>}
        <div class="button-row photo-viewer-arrows">
          <button class="button" type="button" disabled={disabled || position === 0} onClick={() => adjacent(-1)}>
            <ChevronLeft size={17} aria-hidden="true" />Предыдущее фото
          </button>
          <button class="button" type="button" disabled={disabled || position + 1 === files?.length} onClick={() => adjacent(1)}>
            Следующее фото<ChevronRight size={17} aria-hidden="true" />
          </button>
        </div>
      </div>
    </Modal>}
    {!gallery && preview && <figure class="photo-preview">
      <img src={preview} alt="Фотография автомобиля по заказу" />
      <figcaption><button type="button" class="button" onClick={() => setPreview('')}>Закрыть фото</button></figcaption>
    </figure>}
  </section>;
}
