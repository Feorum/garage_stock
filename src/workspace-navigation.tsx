import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import {
  ArrowRightLeft, BookOpen, CalendarDays, ChartNoAxesColumn, ChevronLeft, ChevronRight, ClipboardCheck,
  ClipboardList, FileText, History, List, Menu, PanelsTopLeft, Search, Settings2, Sheet, UserRound, UsersRound,
  Wallet, type LucideIcon,
} from 'lucide-preact';
import { financialTools, getSections, moreTools, resolveRoute, settingsTools } from './navigation.js';
import { menuPage, type MenuEntry } from './owner-menu-route';
import { Brand, Connection, IconButton, Modal, PanelActions } from './interface';
import { OwnerQuickAccess } from './owner-quick-access';
import { OwnerReviewCount } from './owner-workspace';
import { ExecutorMarker } from './executor-marker';
import { orderViewHref, type OrderView } from './dashboard-order-table';
import { ProfilePanel } from './profile-panel';
import type { Navigate, Profile } from './workspace-types';
import './workspace-navigation.css';

const icons: Record<string, LucideIcon> = {
  today: PanelsTopLeft, orders: List, calendar: CalendarDays, review: ClipboardCheck, reports: ChartNoAxesColumn,
  team: UsersRound, finance: Wallet, settings: Settings2, menu: Menu, history: History, clipboard: ClipboardList,
  sheets: Sheet, cash: ArrowRightLeft, profile: UserRound, book: BookOpen, document: FileText,
};

export function WorkspaceNavigation({ profile, active, views, signOut, online, expanded, navigate }: {
  profile: Profile; active: string; views: OrderView[]; signOut(): void; online: boolean; expanded: boolean; navigate: Navigate;
}) {
  const owner = profile.role === 'admin';
  const roleName = owner ? 'Владелец' : 'Механик';
  const name = profile.name || roleName;
  const account = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const hide = (event: Event) => {
      if (account.current?.open && !account.current.contains(event.target as Node)) account.current.open = false;
    };
    document.addEventListener('pointerdown', hide);
    document.addEventListener('focusin', hide);
    return () => {
      document.removeEventListener('pointerdown', hide);
      document.removeEventListener('focusin', hide);
    };
  }, []);
  const workTitle = active === 'history' ? 'История' : active === 'calendar' ? 'Календарь' : 'Мои работы';
  const inMore = moreTools.some(item => item.id === active);
  return <header class="workspace-header">
    <a class="brand-home" href={owner ? '#today' : '#my-work'} aria-label="Garage"><Brand /></a>
    {owner && <OwnerQuickAccess views={views} />}
    {!owner && expanded && <>
      <button type="button" class={'mechanic-back' + (active === 'calendar' ? ' calendar-back' : '')} onClick={() => navigate(active)}>
        <ChevronLeft size={20} aria-hidden="true" />{workTitle}
      </button>
      {active === 'history' && <span class="mechanic-search"><IconButton icon={Search} label="Найти автомобиль" onClick={() => {
        navigate(active);
        window.addEventListener('hashchange', () => requestAnimationFrame(() =>
          document.querySelector<HTMLInputElement>('.mb-search input')?.focus()), { once: true });
      }} /></span>}
    </>}
    <nav class="workspace-nav" aria-label={owner ? 'Кабинет владельца' : 'Кабинет механика'} data-workspace-role={profile.role}>
      {getSections(profile.role).map(item => {
        const Icon = icons[item.icon];
        const menu = ['settings', 'more'].includes(item.id);
        return <a key={item.id} class={'nav-link nav-' + item.id}
          onClick={owner && menu ? event => {
            // WebKit does not always focus a link activated with a pointer.
            // The dialog restores the exact active element when it closes.
            if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
              event.currentTarget.focus({preventScroll:true});
            }
          } : expanded && active === 'calendar' && item.id === active ? event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            navigate(active);
          } : undefined}
          href={'#' + item.id} title={item.label} aria-label={owner ? item.label : undefined}
          aria-haspopup={menu ? 'dialog' : undefined}
          aria-current={active === item.id || item.id === 'more' && inMore ? 'page' : undefined}
          data-subsection={item.id === 'more' && inMore || undefined}
          aria-describedby={owner && item.id === 'shift' ? 'nav-review-status' : undefined}>
          <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
          <span class="nav-label">{item.label}</span>
          {owner && item.id === 'shift' && <OwnerReviewCount />}
        </a>;
      })}
    </nav>
    <div class="account-identity">
      <details class="account-menu" ref={account} onKeyDown={e => {
        if (e.key === 'Escape' && e.currentTarget.open) {
          e.currentTarget.open = false;
          e.currentTarget.querySelector('summary')?.focus();
        }
      }}>
        <summary title={name} data-initial={name.slice(0, 1).toLocaleUpperCase('ru')}>
          {owner ? <span class="account-name">{name}</span> :
            <ExecutorMarker name={name} color={profile.color} id={profile.id} />}
        </summary>
        <div>
          <a class="account-link" href={owner ? '#settings/account' : 'account.html'}
            onClick={() => {
              const trigger = account.current?.querySelector('summary');
              if (account.current) account.current.open = false;
              trigger?.focus({ preventScroll: true });
            }}>Учётная запись</a>
          <button class="button button-small" type="button" onClick={signOut}>Выйти</button>
        </div>
      </details>
      <span class="profile-role">{roleName}</span>
    </div>
    {!online && <div class="network-alert"><Connection online={false} /></div>}
  </header>;
}

interface Item { id: string; label: string; icon: string; hint?: string }

function MenuLinks({ items }: { items: Item[] }) {
  return <ul class="workspace-menu-links">
    {items.map(item => {
      const Icon = icons[item.icon];
      return <li key={item.id}><a href={'#' + item.id}>
        <Icon size={19} aria-hidden="true" />
        <span><strong>{item.label}</strong>{item.hint && <small>{item.hint}</small>}</span>
        <ChevronRight size={16} aria-hidden="true" />
      </a></li>;
    })}
  </ul>;
}

export function OwnerMenu({ entry, dismiss, views, profileId, onNameSaved, children }: {
  entry: MenuEntry; dismiss(oneLevel?: boolean): void; views: OrderView[]; profileId: string; onNameSaved(name: string): void; children?: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const page = menuPage(entry.hash);
  const prev = useRef(page);
  const title = resolveRoute('admin', entry.hash).label || 'Настройки';
  const parent = entry.path.at(-1) || (page.startsWith('settings/') ? 'settings' : '');
  const parentLabel = parent && resolveRoute('admin', '#' + parent).label;
  const items = page === 'finance' ? financialTools : page === 'settings' ? settingsTools : page === 'more' ? moreTools : null;
  const isSmall = items || page.startsWith('settings/');
  const close = () => dismiss();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const link = Array.from(dialog.querySelectorAll<HTMLAnchorElement>('.workspace-menu-links a'))
      .find(a => a.hash === '#' + prev.current);
    const heading = dialog.querySelector<HTMLElement>('.workspace-menu-title');
    dialog.scrollTop = 0;
    (link || heading)?.focus({ preventScroll: true });
    if (link) link.scrollIntoView({ block: 'nearest' });
    prev.current = page;
  }, [page]);
  return <Modal title={title} className={'workspace-menu' + (isSmall ? '' : ' is-tool')} dialogRef={ref} dismiss={close}>
    <div class="workspace-menu-head">
      <h1 class="workspace-menu-title" tabIndex={-1}>{title}</h1>
      <PanelActions back={parentLabel ? { label: 'Назад · ' + parentLabel, run: () => dismiss(true) } : undefined}
        close={close} closeLabel="Закрыть окно" />
    </div>
    <div class="workspace-menu-body" key={page}>
      {items ? <MenuLinks items={items} />
        : page === 'settings/account' ? <ProfilePanel profileId={profileId} onNameSaved={onNameSaved} />
        : page === 'settings/views' ? <>
            <MenuLinks items={[{ id: 'orders', label: 'Основная', icon: 'orders' }, ...views.map(view => ({
              id: orderViewHref(view.id).slice(1), label: view.name, icon: 'orders',
            }))]} />
            <p class="field-hint">Откройте вид и выберите «Столбцы», чтобы изменить его состав и порядок.</p>
          </> : children}
    </div>
  </Modal>;
}
