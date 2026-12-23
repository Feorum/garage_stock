import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ChevronRight, X } from 'lucide-preact';
import { getSections, ownerReportTools } from './navigation.js';
import { matchesOrder } from './dashboard-model';
import { maskedVin, orderViewHref, type OrderView } from './dashboard-order-table';
import { formatOrderDay } from './order-calendar';
import { useDashboardRows, useOwnerData, useResource } from './owner-data';
import './owner-quick-access.css';

const shortcuts = [
  { href: '#orders/new', label: 'Новый заказ' },
  { href: '#orders/custom-new', label: 'Новый кастомный заказ' },
  ...ownerReportTools,
];

function SearchIcon() {
  return <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" />
  </svg>;
}

function QuickAccessDialog({ views, dismiss }: { views: OrderView[]; dismiss(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [allActions, setAllActions] = useState(false);
  const rows = useDashboardRows();
  const store = useOwnerData();
  const regular = useResource(store.orders);
  const custom = useResource(store.custom);
  const loading = !regular.loaded || !custom.loaded;
  const failed = regular.failed || custom.failed;
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  const matches = needle ? rows.filter(order => matchesOrder(order, needle)) : [];
  const visible = showAll ? matches : matches.slice(0, 12);
  const actions = needle ? [
    ...shortcuts,
    ...getSections('admin').map(item => ({ href: '#' + item.id, label: item.label })),
    ...views.map(view => ({ href: orderViewHref(view.id), label: view.name })),
  ].filter(item => item.label.toLocaleLowerCase('ru-RU').includes(needle)) : allActions ? shortcuts : shortcuts.slice(0, 3);

  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    panel.querySelector('input')?.focus();
    // Back can restore the page before its hashchange event arrives. Do
    // not let that delayed event close a freshly reopened action menu.
    const openingHash = location.hash;
    const closeOnNavigate = () => { if (location.hash !== openingHash) panel.close(); };
    window.addEventListener('hashchange', closeOnNavigate);
    return () => {
      window.removeEventListener('hashchange', closeOnNavigate);
      panel.close();
    };
  }, []);

  return <dialog ref={dialog} class="quick-dialog" aria-label="Поиск и действия" onClose={dismiss}
    onClick={event => {
      if (event.target === dialog.current) dialog.current?.close();
      const link = (event.target as Element).closest('a');
      if (link && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) dialog.current?.close();
    }}>
    <div class="quick-panel">
      <div class="quick-heading"><h2>Поиск и действия</h2>
        <button type="button" class="quick-close" aria-label="Закрыть поиск" onClick={() => dialog.current?.close()}><X size={19} aria-hidden="true" /></button>
      </div>
      <label class="quick-input"><SearchIcon />
        <input type="search" aria-label="Поиск по заказам и действиям" placeholder="Автомобиль, VIN или действие"
          value={query} onInput={event => { setQuery(event.currentTarget.value); setShowAll(false); }}
          onKeyDown={event => {
            if (event.isComposing || !needle) return;
            const first = dialog.current?.querySelector<HTMLAnchorElement>('.quick-results a');
            if (first && event.key === 'Enter' && matches.length + actions.length === 1) {
              event.preventDefault();
              first.click();
            } else if (first && event.key === 'ArrowDown') {
              event.preventDefault();
              first.focus();
            }
          }} />
      </label>
      <div class="quick-results">
        {needle && <section aria-label="Найденные заказы">
          <h3>Заказы <span aria-live="polite">{matches.length}</span></h3>
          {loading && <p role="status">Загружаем заказы…</p>}
          {failed && <p role="status">Часть заказов недоступна.{' '}
            <button type="button" class="quick-more" onClick={() => void store.refreshBoard()}>Обновить</button>
          </p>}
          {visible.map(order => <a key={order.key} class="quick-order" href={order.href}>
            <span><strong>{order.vehicle}</strong><small>{[
              maskedVin(order.vin), order.isCustom && 'Кастомный',
              order.date && formatOrderDay(order.date),
              order.inReview ? 'На проверке' : order.phaseLabel,
            ].filter(Boolean).join(' · ')}</small></span><ChevronRight size={16} aria-hidden="true" />
          </a>)}
          {visible.length < matches.length && <button class="quick-more" type="button"
            onClick={() => setShowAll(true)}>Показать все ({matches.length})</button>}
          {!matches.length && !loading && !failed && <p role="status">Заказы не найдены.</p>}
        </section>}
        {actions.length > 0 && <section aria-label="Действия">
          <h3>Действия</h3>
          <div class="quick-actions">{actions.map(item => <a href={item.href} key={item.href}>
            {item.label}<ChevronRight size={16} aria-hidden="true" />
          </a>)}</div>
          {!needle && <button class="quick-more" type="button" aria-expanded={allActions}
            onClick={() => setAllActions(!allActions)}>{allActions ? 'Свернуть действия' : 'Все действия'}</button>}
        </section>}
      </div>
    </div>
  </dialog>;
}

export function OwnerQuickAccess({ views }: { views: OrderView[] }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey ||
          event.code !== 'KeyK' || event.isComposing || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      trigger.current?.click();
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return <>
    <button ref={trigger} class="quick-launch" type="button" aria-haspopup="dialog"
      aria-keyshortcuts="Meta+k Control+k" title="Поиск и действия" aria-label="Поиск и действия"
      onClick={() => { trigger.current?.focus({ preventScroll: true }); setOpen(true); }}>
      <SearchIcon /><span>Поиск и действия</span><kbd aria-hidden="true" data-keys={navigator.platform.includes('Mac') ? '⌘ K' : 'Ctrl K'} />
    </button>
    {open && <QuickAccessDialog views={views} dismiss={() => setOpen(false)} />}
  </>;
}
