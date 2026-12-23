import { render } from 'preact';
import { useSyncExternalStore } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createAuthController } from './auth.js';
import { isOwnerOrderDetail, resolveRoute } from './navigation.js';
import { installRussianValidation } from './locale.js';
import { clearOtherHandoffDrafts } from './handoff-draft';
import { MechanicBoard, type BoardSection } from './mechanic-board';
import { useBoardChanges } from './mechanic-board-data';
import { MechanicData, useMechanicData } from './mechanic-data';
import { OwnerOrderDialog, OwnerWorkspace, TabWidgets } from './owner-workspace';
import { isVisibleOrderView, orderTableDefaults, orderViewHref, readOrderTableSettings } from './dashboard-order-table';
import { OwnerPreferences, OwnerPreferenceStatus, useOwnerPreference } from './owner-preferences';
import { OwnerData, useOwnerData } from './owner-data';
import { journalError } from './owner-journal-data';
import { OwnerMenu, WorkspaceNavigation } from './workspace-navigation';
import { Brand } from './interface';
import { useWorkspaceRoute } from './workspace-route';
import { MechanicSettings } from './mechanic-settings';
import { accountRequest } from './mechanic-accounts';
import { PayView } from './pay';
import { MyEarnings } from './my-earnings';
import { MechanicCalendar } from './mechanic-calendar';
import { OwnerOrderResults } from './owner-order-results';
import { OwnerCashFlow } from './owner-cash-flow';
import { OwnerActPayments } from './owner-act-payments';
import { LedgerView } from './ledger-view';
import { SheetsView } from './sheets-view';
import type { Client, Navigate, Profile } from './workspace-types';

type Auth = ReturnType<typeof createAuthController>;
type State =
  | { status: 'loading' | 'signed_out' | 'error'; message?: string }
  | { status: 'ready'; profile: Profile };
const brand = <Brand />;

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

const journalRoutes: Record<string,string> = {
  'cash-flow':'reports', 'act-payments':'reports?panel=acts', 'order-results':'reports?panel=results',
};

function FinancialBookmark({ client, route, covered }: { client: Client; route: string; covered: boolean }) {
  const { journal, journalSubmission } = useOwnerData();
  const report = useSyncExternalStore(journal.subscribe, journal.get);
  const [legacy, setLegacy] = useState(journal.mode.current === 'legacy');
  useLayoutEffect(() => {
    if (legacy || covered || location.hash.split(/[?/]/)[0] !== '#' + route) return;
    if (journal.mode.current === 'journal' || journalSubmission.get()) {
      journal.mode.current = 'journal';
      location.replace('#' + journalRoutes[route]);
      return;
    }
    // Follow the workspace reader, including a replacement of the initial
    // request. Only a missing RPC can select the old financial workflow.
    const code = (report.failure as { code?: string })?.code;
    if (code === 'PGRST202' || code === '42883') {
      journal.mode.current = 'legacy';
      setLegacy(true);
    }
  }, [journal, journalSubmission, report, route, legacy, covered]);
  if (legacy) {
    if (route === 'order-results') return <OwnerOrderResults client={client} />;
    if (route === 'cash-flow') return <OwnerCashFlow client={client} covered={covered} />;
    return <OwnerActPayments client={client} covered={covered} />;
  }
  if (report.failure) return <p role="alert">{journalError(report.failure)}{' '}
    <button type="button" class="button" onClick={() => void journal.read(true).catch(() => {})}>Повторить</button>
  </p>;
  return <p role="status">Открываем отчёты…</p>;
}

function OwnerTool({ client, profile, route, navigate, inMenu = false, covered = false }: {
  client: Client; profile: Profile; route: ReturnType<typeof resolveRoute>; navigate: Navigate; inMenu?: boolean; covered?: boolean;
}) {
  if (profile.role !== 'admin') return null;
  let content;
  switch (route.id) {
    case 'mechanics': content = <MechanicSettings client={client} />; break;
    case 'ledger': content = <LedgerView client={client} />; break;
    case 'sheets': content = <SheetsView client={client} navigate={navigate} />; break;
    case 'order-results': case 'cash-flow': case 'act-payments':
      content=<FinancialBookmark route={route.id} client={client} covered={covered}/>; break;
    case 'pay': content = <PayView client={client} profile={profile} recordId={route.record} />; break;
    default: return null;
  }
  return <div class="workspace-tool">
    {!inMenu && route.section.id === 'reports' && <nav aria-label="Раздел отчётов" class="jr-tool-links">
      <a href="#reports">К отчётам</a>
      <a href="#finance" aria-haspopup="dialog" onClick={event=>event.currentTarget.focus({preventScroll:true})}>Инструменты отчётов</a>
    </nav>}
    {!inMenu && ['pay', 'ledger', 'sheets'].includes(route.id) && <h1 data-route-heading tabIndex={-1}>{route.label}</h1>}
    {['pay', 'sheets', 'ledger'].includes(route.id) && <TabWidgets tab={route.id === 'pay' && route.record ? 'pay-detail' : route.id} />}
    {content}
    {route.id === 'mechanics' && <TabWidgets tab="mechanics" />}
  </div>;
}

function MechanicWorkspace({ client, profile, route, navigate }: {
  client: Client; profile: Profile; route: ReturnType<typeof resolveRoute>; navigate: Navigate;
}) {
  const actions = useBoardChanges(client);
  const store = useMechanicData();
  const previous = useRef(route.id);
  useEffect(() => {
    if (previous.current === route.id) return;
    previous.current = route.id;
    return store.revisit(route.id);
  }, [store, route.id]);
  const props = { client, profile, actions, navigate, recordId: route.record };
  if (route.id === 'my-pay') return <MyEarnings />;
  if (route.id === 'calendar') return <MechanicCalendar {...props} week={route.view} />;
  return <MechanicBoard {...props} section={route.id as BoardSection} />;
}

function Workspace({ auth, client, profile }: { auth: Auth; client: Client; profile: Profile }) {
  const { hash, origin, positions, navigate, dismiss, menu, dismissMenu } = useWorkspaceRoute(profile.role);
  const [online, setOnline] = useState(navigator.onLine);
  const [displayName, setDisplayName] = useState(profile.name);
  useEffect(() => setDisplayName(profile.name), [profile.name]);
  const main = useRef<HTMLElement>(null);
  const previous = useRef(hash);
  const route = resolveRoute(profile.role, hash);
  const drawer = profile.role === 'admin' && isOwnerOrderDetail(route.id, route.record);
  const frontRoute = drawer ? resolveRoute(profile.role, origin) : route;
  const visibleRoute = menu ? resolveRoute(profile.role, menu.origin) : frontRoute;
  const previousMenuOrigin = useRef(menu?.origin);
  const [savedTables, , tablesReady] = useOwnerPreference('orderTable', orderTableDefaults);
  const savedViews = readOrderTableSettings(savedTables).views;
  const views = savedViews.filter(isVisibleOrderView);
  const view = visibleRoute.id === 'orders' && !visibleRoute.record
    ? views.find(v => v.id === new URLSearchParams(visibleRoute.query).get('view')) : undefined;
  const pageLabel = menu ? frontRoute.label
    : visibleRoute.id === 'orders' && visibleRoute.record === 'new' ? 'Новый заказ'
    : visibleRoute.id === 'orders' && visibleRoute.record === 'custom-new' ? 'Новый кастомный заказ'
    : visibleRoute.id === 'reports' && visibleRoute.record ? 'Отчёт по работам'
    : view?.name || visibleRoute.label;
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
    const returnedFromMenu = previousMenuOrigin.current === hash;
    previousMenuOrigin.current = menu?.origin;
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
      if (menu || returnedFromMenu) return;
    }
    const target = main.current?.querySelector<HTMLElement>('[data-route-heading]') || main.current;
    target?.focus({ preventScroll: true });
    window.scrollTo(0, positions.get(hash) ?? 0);
  }, [hash, profile.role, origin, pageLabel]);
  const owner = profile.role === 'admin';
  const props = { client, profile, navigate, section: visibleRoute.id, recordId: visibleRoute.record };
  const showTool = ['mechanics', 'ledger', 'sheets', 'order-results', 'cash-flow', 'act-payments', 'pay'].includes(visibleRoute.id);
  const expanded = !owner && !!route.record && ['my-work', 'history', 'calendar'].includes(route.id);
  return (
    <div class={'workspace ' + (owner ? 'owner-space' : 'mechanic-space') + (expanded ? ' has-visit' : '')}>
      <WorkspaceNavigation profile={{ ...profile, name: displayName }} active={frontRoute.section.id} views={views}
        signOut={() => void auth.signOut()} online={online} expanded={expanded} navigate={navigate} />
      <main ref={main} tabIndex={-1} id="main-content" class="workspace-main">
        <div class="workspace-page">
        <OwnerPreferenceStatus />
        {owner ? <>
          {showTool
            ? <OwnerTool client={client} profile={profile} route={visibleRoute} navigate={navigate} covered={!!menu} />
            : <OwnerWorkspace {...props} online={online} title={view?.name} viewId={view?.id} query={visibleRoute.query} />}
        </> : <MechanicWorkspace client={client} profile={profile} route={route} navigate={navigate} />}
        </div>
        {owner && menu && <OwnerMenu entry={menu} dismiss={dismissMenu} views={views} profileId={profile.id} onNameSaved={setDisplayName}>
          <OwnerTool key={frontRoute.id} client={client} profile={profile} route={frontRoute} navigate={navigate} inMenu />
        </OwnerMenu>}
        {drawer && route.record && <OwnerOrderDialog client={client} profile={profile} navigate={navigate}
          recordId={route.record} directReview={route.view === 'review'} dismiss={dismiss} toolLabel={menu ? frontRoute.label : undefined} returnHash={origin || '#today'} />}
      </main>
    </div>
  );
}

function App() {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [waitingForNetwork, setWaitingForNetwork] = useState(() => !navigator.onLine);
  const auth = useRef<Auth | null>(null);
  const client = useRef<Client | null>(null);
  useEffect(() => {
    // On an offline section reload only the public shell is available. Keep
    // the route and start the normal session/profile checks on reconnect.
    if (waitingForNetwork) {
      const resume = () => setWaitingForNetwork(false);
      window.addEventListener('online', resume);
      if (navigator.onLine) resume();
      return () => window.removeEventListener('online', resume);
    }
    let mounted = true;
    // A brief reconnection can end before the profile arrives. Discard
    // that attempt, but leave an already open workspace and its drafts alone.
    const pauseStartup = () => {
      mounted = false;
      setWaitingForNetwork(true);
    };
    window.addEventListener('offline', pauseStartup);
    async function start() {
      try {
        const { sb } = await import('./supabase.js');
        if (!mounted) return;
        client.current = sb;
        auth.current = createAuthController(sb, {
          onChange: (next: State) => {
            if (!mounted) return;
            if (next.status === 'ready' || next.status === 'signed_out')
              window.removeEventListener('offline', pauseStartup);
            if (next.status === 'ready') clearOtherHandoffDrafts(next.profile);
            if (next.status === 'signed_out') clearOtherHandoffDrafts();
            setState(next);
          },
        });
        await auth.current.start();
      } catch {
        if (mounted) setState({ status: 'error', message: 'Проверьте подключение и повторите попытку.' });
      }
    }
    if (navigator.onLine) void start();
    else pauseStartup();
    return () => {
      mounted = false;
      window.removeEventListener('offline', pauseStartup);
      auth.current?.destroy();
    };
  }, [waitingForNetwork]);
  if (waitingForNetwork) return <main id="main-content" tabIndex={-1} class="startup">
    {brand}
    <h1>Нет подключения к интернету</h1>
    <p role="status">Когда связь восстановится, Garage проверит доступ и снова откроет раздел.</p>
    <button class="button" type="button" onClick={() => location.reload()}>Повторить</button>
  </main>;
  if (state.status === 'ready' && auth.current && client.current) {
    const key = state.profile.id + state.profile.role;
    const workspace = <Workspace key={key} profile={state.profile} auth={auth.current} client={client.current} />;
    return state.profile.role === 'admin' ? <OwnerData key={key} client={client.current} ownerId={state.profile.id}>
      <OwnerPreferences client={client.current} ownerId={state.profile.id}>{workspace}</OwnerPreferences>
    </OwnerData> : <MechanicData key={key} client={client.current} profileId={state.profile.id}>
      {workspace}
    </MechanicData>;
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
const app = document.getElementById('app')!;
app.replaceChildren();
render(<App />, app);
