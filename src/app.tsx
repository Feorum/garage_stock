import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createAuthController } from './auth.js';
import { getSections, isOwnerOrderDetail, resolveRoute } from './navigation.js';
import { installRussianValidation } from './locale.js';
import type { Section as ShiftSection } from './shift-model';
import { MechanicBoard } from './mechanic-board';
import { OwnerOrderDialog, OwnerReviewCount, OwnerWorkspace, TabWidgets } from './owner-workspace';
import { isVisibleOrderView, orderTableDefaults, orderViewHref, readOrderTableSettings } from './dashboard-order-table';
import { OwnerPreferences, OwnerPreferenceStatus, useOwnerPreference } from './owner-preferences';
import { OwnerData } from './owner-data';
import { OwnerQuickAccess } from './owner-quick-access';
import { useWorkspaceRoute } from './workspace-route';
import { ExecutorMarker } from './executor-marker';
import { MechanicSettings } from './mechanic-settings';
import { accountRequest } from './mechanic-accounts';
import { PayView } from './pay';
import { MyEarnings } from './my-earnings';
import { OwnerOrderResults } from './owner-order-results';
import { OwnerCashFlow } from './owner-cash-flow';
import { OwnerActPayments } from './owner-act-payments';
import { LedgerView } from './ledger-view';
import { SheetsView } from './sheets-view';
import type { Client, Profile } from './workspace-types';

type Auth = ReturnType<typeof createAuthController>;
type State =
  | { status: 'loading' | 'signed_out' | 'error'; message?: string }
  | { status: 'ready'; profile: Profile };
const brand = (
  <span class="wordmark" aria-label="Garage">
    <span class="brand-mark" aria-hidden="true"><i /><i /><i /></span>Garage
  </span>
);

function SignIn({ auth, client, message }: { auth: Auth; client: Client; message?: string }) {
  const [feedback, setFeedback] = useState(message || '');
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<'sign-in' | 'recover' | 'register'>('sign-in');
  const recovery = mode === 'recover';
  const registering = mode === 'register';
  const locked = useRef(false);
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (locked.current) return;
    const form = event.currentTarget as HTMLFormElement;
    const data = new FormData(form);
    const identifier = String(data.get('identifier') || '').trim();
    locked.current = true;
    setLoading(true);
    setFeedback('');
    try {
      if (registering) {
        const result = await accountRequest<{ submitted: boolean }>(client, {
          action: 'register', name: identifier, password: String(data.get('password') || ''),
        });
        if (!result.submitted) throw new Error('Сервис не подтвердил отправку заявки.');
        setMode('sign-in');
        setFeedback('Заявка отправлена. После одобрения владельцем войдите по имени и паролю.');
      } else if (recovery) {
        const { error } = await client.auth.resetPasswordForEmail(identifier, {
          redirectTo: new URL('account.html', location.href).href,
        });
        if (error) throw error;
        setFeedback('Если учётная запись существует, мы отправили ссылку на указанную почту.');
      } else {
        const result = await auth.signIn(identifier, String(data.get('password') || ''));
        if (result?.error) setFeedback(result.error);
        const password = form.elements.namedItem('password') as HTMLInputElement | null;
        if (password) password.value = '';
      }
    } catch (error) {
      setFeedback(registering && error instanceof Error ? error.message :
        'Не удалось связаться с сервисом. Проверьте подключение и повторите попытку.');
    } finally {
      locked.current = false;
      setLoading(false);
    }
  }
  return (
    <main id="main-content" tabIndex={-1} class="login-layout">
      <section class="login-panel">
        {brand}
        <h1>{registering ? 'Заявка механика' : recovery ? 'Восстановление пароля' : 'Вход в мастерскую'}</h1>
        <form class="login-form" onSubmit={submit} key={mode}>
          <label for="identifier">{registering ? 'Имя механика' : recovery ? 'Электронная почта' : 'Имя или электронная почта'}</label>
          <input name="identifier" id="identifier" type={recovery ? 'email' : 'text'} autoComplete={recovery ? 'email' : 'username'}
            maxLength={registering ? 120 : 254} autoCapitalize="none" spellcheck={false} required />
          {!recovery && <>
            <label for="password">Пароль</label>
            <input name="password" id="password" type="password" autoComplete={registering ? 'new-password' : 'current-password'}
              minLength={registering ? 12 : undefined} required />
          </>}
          {registering && <p class="field-hint">Пароль от 12 символов. Вход откроется после одобрения владельцем.</p>}
          <button class="button button-primary" type="submit" disabled={loading}>
            {loading ? 'Подождите…' : registering ? 'Отправить заявку' : recovery ? 'Получить ссылку' : 'Войти'}
          </button>
          <p class="form-feedback" role="status">{feedback}</p>
        </form>
        <div class="button-row login-links">
          {mode === 'sign-in' ? <>
            <button class="button button-small" type="button" disabled={loading}
              onClick={() => { setMode('register'); setFeedback(''); }}>Создать аккаунт механика</button>
            <button class="button button-small" type="button" disabled={loading}
              onClick={() => { setMode('recover'); setFeedback(''); }}>Восстановить пароль</button>
          </> : <button class="button button-small" type="button" disabled={loading}
            onClick={() => { setMode('sign-in'); setFeedback(''); }}>Вернуться ко входу</button>}
        </div>
      </section>
    </main>
  );
}

function TabIcon({ icon }: { icon: string }) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      {icon === 'team' && <><circle cx="9" cy="8" r="3.3" /><path d="M2.5 20v-2a6.5 6.5 0 0 1 13 0v2M16 5a3.2 3.2 0 0 1 0 6M17.5 14a5 5 0 0 1 4 4.9V20" /></>}
      {icon === 'home' && <><path d="m3 10 9-7.5 9 7.5M5.5 9v11h13V9" /><path d="M10 20v-6h4v6" /></>}
      {icon === 'review' && <><rect x="3.5" y="3.5" width="17" height="17" rx="3" /><path d="m7.5 12 3 3 6-6" /></>}
      {icon === 'orders' && <><path d="M8 5H5v16h14V5h-3" /><rect x="8" y="3" width="8" height="4" rx="1" /><path d="M8 11h8m-8 4h5" /></>}
      {icon === 'book' && <path d="M12 5.5C9 3.8 5.5 3.7 2.5 4.5v15c3-.8 6.5-.7 9.5 1 3-1.7 6.5-1.8 9.5-1v-15c-3-.8-6.5-.7-9.5 1Zm0 0v15" />}
      {icon === 'history' && <path d="M3 12a9 9 0 1 0 2.7-6.4L3 8.3m0-4.5v4.6h4.6M12 7v5l3.4 2" />}
    </svg>
  );
}

function Workspace({ auth, client, profile }: { auth: Auth; client: Client; profile: Profile }) {
  const { hash, origin, positions, navigate, dismiss } = useWorkspaceRoute(profile.role);
  const [online, setOnline] = useState(navigator.onLine);
  const behind = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  const previous = useRef(hash);
  const route = resolveRoute(profile.role, hash);
  const drawer = profile.role === 'admin' && isOwnerOrderDetail(route.id, route.record);
  const visibleRoute = drawer ? resolveRoute(profile.role, origin) : route;
  const [savedTables, , tablesReady] = useOwnerPreference('orderTable', orderTableDefaults);
  const savedViews = readOrderTableSettings(savedTables).views;
  const views = savedViews.filter(isVisibleOrderView);
  const view = visibleRoute.id === 'orders' && !visibleRoute.record
    ? views.find(v => v.id === new URLSearchParams(visibleRoute.query).get('view')) : undefined;
  const pageLabel = view?.name || visibleRoute.label;
  useEffect(() => {
    if (!tablesReady || profile.role !== 'admin' || route.id !== 'orders' || route.record) return;
    const params = new URLSearchParams(route.query);
    const requestedView = savedViews.find(tab => tab.id === params.get('view'));
    if (!requestedView || isVisibleOrderView(requestedView)) return;
    params.delete('view');
    location.replace(orderViewHref() + (params.size ? '?' + params : ''));
  }, [tablesReady, hash, savedTables]);
  useEffect(() => {
    const net = () => setOnline(navigator.onLine);
    const restored = (event: PageTransitionEvent) => { if (event.persisted) void auth.refresh(true); };
    window.addEventListener('pageshow', restored);
    window.addEventListener('offline', net);
    window.addEventListener('online', net);
    return () => {
      window.removeEventListener('pageshow', restored);
      window.removeEventListener('offline', net);
      window.removeEventListener('online', net);
    };
  }, []);
  useLayoutEffect(() => {
    document.title = (drawer ? 'Карточка заказа' : pageLabel) + ' · Garage';
    if (previous.current === hash) return;
    const prior = resolveRoute(profile.role, previous.current);
    previous.current = hash;
    // Inline rows retain their focus and scroll position when opened or folded.
    if (profile.role === 'mechanic' && prior.id === route.id) return;
    // Moving the selected week updates the same calendar in place.
    if (profile.role === 'admin' && prior.id === 'home' && route.id === 'home') return;
    // The order dialog owns focus and restores it to the originating row on close.
    if (profile.role === 'admin') {
      const wasDrawer = isOwnerOrderDetail(prior.id, prior.record);
      if (drawer) return;
      if (wasDrawer && hash === origin) {
        window.scrollTo(0, positions.get(hash) ?? 0);
        window.dispatchEvent(new Event('garage-order-drawer-closed'));
        return;
      }
    }
    const target = main.current?.querySelector<HTMLElement>('[data-route-heading]') || main.current;
    target?.focus({ preventScroll: true });
    window.scrollTo(0, positions.get(hash) ?? 0);
  }, [hash, profile.role, origin, pageLabel]);
  let screen;
  const props = { client, profile, navigate, section: visibleRoute.id, recordId: visibleRoute.record };
  if (profile.role === 'admin') {
    switch (visibleRoute.id) {
      case 'mechanics':
        screen = <MechanicSettings client={client} />;
        break;
      case 'ledger':
        screen = <LedgerView client={client} />;
        break;
      case 'sheets':
        screen = <SheetsView client={client} navigate={navigate} />;
        break;
      case 'order-results':
        screen = <OwnerOrderResults client={client} />;
        break;
      case 'cash-flow':
        screen = <OwnerCashFlow client={client} />;
        break;
      case 'act-payments':
        screen = <OwnerActPayments client={client} />;
        break;
      case 'pay':
        screen = <PayView client={client} profile={profile} recordId={visibleRoute.record} />;
        break;
      default:
        screen = <OwnerWorkspace {...props} title={view?.name} viewId={view?.id} query={visibleRoute.query} />;
    }
  } else if (route.id === 'my-pay') screen = <MyEarnings client={client} profileId={profile.id} />;
  else screen = <MechanicBoard {...props} section={route.id as ShiftSection} />;
  const roleName = profile.role === 'admin' ? 'Владелец' : 'Механик';
  const cabinet = profile.role === 'admin' ? 'Кабинет владельца' : 'Кабинет механика';
  const name = profile.name || roleName;
  const today = new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Minsk',
  }).format(new Date());
  return (
    <div class="workspace">
      <header class="workspace-header">
        {brand}
        <div class="nav-group">
          <span class="nav-caption">{cabinet}</span>
          <nav class="workspace-nav" aria-label={cabinet} data-workspace-role={profile.role}>
            {getSections(profile.role).map(item => (
              <a key={item.id} class="nav-link" href={'#' + item.id} aria-label={item.label} title={item.label}
                aria-describedby={profile.role === 'admin' && item.id === 'shift' ? 'nav-review-status' : undefined}
                aria-current={visibleRoute.section.id === item.id && !view ? 'page' : undefined}>
                <TabIcon icon={item.icon} /><span class="nav-label">{item.label}</span>
                {profile.role === 'admin' && item.id === 'shift' && <OwnerReviewCount />}
              </a>
            ))}
            {profile.role === 'admin' && views.map(tab => <a key={tab.id} class="nav-link nav-order-view" href={orderViewHref(tab.id)}
              title={tab.name} aria-current={view?.id === tab.id ? 'page' : undefined}>
              <TabIcon icon="orders" /><span class="nav-label">{tab.name}</span>
            </a>)}
          </nav>
        </div>
        <div class="account-identity">
          <div class="account-controls">
            <details class="account-menu">
              <summary>
                {profile.role === 'mechanic'
                  ? <ExecutorMarker name={name} color={profile.color} id={profile.id} />
                  : name}
              </summary>
              <div>
                {profile.role === 'mechanic' && <a class="account-link" href="#my-pay" onClick={e => {
                  const menu = e.currentTarget.closest('details');
                  if (menu) menu.open = false;
                }}>Мои выплаты</a>}
                <a class="account-link" href="account.html">Учётная запись</a>
                <button class="button button-small" type="button" onClick={() => auth.signOut()}>Выйти</button>
              </div>
            </details>
            <span class="profile-role">{roleName}</span>
          </div>
        </div>
      </header>
      <div class="workspace-body">
        <div class={'workspace-topbar' + (profile.role === 'admin' ? ' has-quick-access' : '')}>
          {profile.role === 'admin' ? <OwnerQuickAccess views={views} /> : <span class="workspace-path">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 20V7l9-4 9 4v13h-3V10H6v10z M6 14h12 M6 17h12" />
            </svg>
            Мастерская <span class="path-divider" aria-hidden="true">/</span> <b>{pageLabel}</b>
          </span>}
          <div class="workspace-status">
            <span class="workshop-date">{today}</span>
            <span class={'connection' + (online ? '' : ' is-offline')} role="status">
              {online ? 'В сети' : 'Нет сети'}
            </span>
          </div>
        </div>
        <main ref={main} tabIndex={-1} id="main-content" class="workspace-main">
          <div ref={behind}>
            <OwnerPreferenceStatus />
            {profile.role === 'admin' && ['pay', 'ledger', 'sheets'].includes(visibleRoute.id) && (
              <div class="page-heading"><h1>{visibleRoute.label}</h1></div>
            )}
            {profile.role === 'admin' && (['mechanics', 'pay', 'sheets', 'ledger'].includes(visibleRoute.id)
              || visibleRoute.id === 'reports' && visibleRoute.record) && <TabWidgets tab={visibleRoute.record ? visibleRoute.id + '-detail' : visibleRoute.id} />}
            {screen}
          </div>
          {drawer && route.record && <OwnerOrderDialog client={client} profile={profile} navigate={navigate}
            recordId={route.record} directReview={route.view === 'review'} behind={behind} dismiss={dismiss} returnHash={origin || '#shift'} />}
        </main>
      </div>
    </div>
  );
}

function App() {
  const [state, setState] = useState<State>({ status: 'loading' });
  const auth = useRef<Auth | null>(null);
  const client = useRef<Client | null>(null);
  useEffect(() => {
    let mounted = true;
    async function start() {
      try {
        const { sb } = await import('./supabase.js');
        if (!mounted) return;
        client.current = sb;
        auth.current = createAuthController(sb, {
          onChange: (next: State) => {
            if (mounted) setState(next);
          },
        });
        await auth.current.start();
      } catch {
        if (mounted) setState({ status: 'error', message: 'Проверьте подключение и повторите попытку.' });
      }
    }
    void start();
    return () => {
      mounted = false;
      auth.current?.destroy();
    };
  }, []);
  if (state.status === 'ready' && auth.current && client.current) {
    const key = state.profile.id + state.profile.role;
    const workspace = <Workspace key={key} profile={state.profile} auth={auth.current} client={client.current} />;
    return state.profile.role === 'admin' ? <OwnerData key={key} client={client.current} ownerId={state.profile.id}>
      <OwnerPreferences client={client.current} ownerId={state.profile.id}>{workspace}</OwnerPreferences>
    </OwnerData> : workspace;
  }
  if (state.status === 'signed_out' && auth.current)
    return <SignIn auth={auth.current} client={client.current!} message={state.message} />;
  return (
    <main id="main-content" tabIndex={-1} class="startup">
      {brand}
      {state.status === 'error' && <h1>Не удалось открыть рабочее пространство</h1>}
      <p role="status">{('message' in state && state.message) || 'Открываем рабочее пространство…'}</p>
      {state.status === 'error' && (
        <div class="button-row">
          <button class="button" onClick={() => (auth.current ? auth.current.refresh() : location.reload())}>
            Повторить
          </button>
          {auth.current && (
            <button class="button" onClick={() => auth.current?.signOut()}>
              Выйти
            </button>
          )}
        </div>
      )}
    </main>
  );
}
installRussianValidation();
document.querySelector('.skip-link')?.addEventListener('click', (event) => {
  event.preventDefault();
  document.getElementById('main-content')?.focus();
});
if (import.meta.env.PROD && 'serviceWorker' in navigator)
  navigator.serviceWorker.register('./sw.js').catch(() => {});
render(<App />, document.getElementById('app')!);
