const ROLES = new Set(['admin', 'mechanic']);

// Only an invalidation hint. The token payload never authorizes a user or
// supplies a role. Both still come from getUser() and the active profile.
function sessionMarker(session) {
  if (!session?.access_token) return null;
  try {
    const payload = session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const id = JSON.parse(atob(payload)).session_id;
    if (typeof id === 'string' && id) return id;
  } catch { /* An unreadable marker cannot prove session continuity. */ }
  return undefined;
}

export function authErrorMessage(error = {}) {
  const code = error.code || '';
  if (code === 'email_not_confirmed') return 'Подтвердите адрес электронной почты по ссылке из письма.';
  if (code === 'user_banned') return 'Доступ к учётной записи ограничен. Обратитесь к владельцу.';
  if (error.status === 429 || code.startsWith('over_')) return 'Слишком много попыток. Подождите немного и повторите вход.';
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(error.message || '')) return 'Неверный адрес электронной почты или пароль.';
  return 'Не удалось войти. Проверьте адрес электронной почты, пароль и подключение.';
}

// Profile requests may finish after logout or a new session. Only the latest request may render.
export function createAuthController(client, { onChange }) {
  let revision = 0;
  let subscription;
  let scheduled;
  let login = null;
  let needsSignIn = false;
  let signingOut = false;
  let destroyed = false;
  let visibleAccountId = null;
  let visibleSession = null;
  const observedAccounts = new Set();
  let status = 'loading';

  function invalidateRefresh() {
    clearTimeout(scheduled);
    scheduled = undefined;
    revision += 1;
    return revision;
  }

  function emit(state) {
    status = state.status;
    visibleAccountId = status === 'ready' ? state.profile.id : null;
    if (!visibleAccountId) visibleSession = null;
    if (visibleAccountId) {
      observedAccounts.clear();
      observedAccounts.add(visibleAccountId);
    }
    if (!destroyed) onChange(state);
  }

  function signedOut(message = '') {
    invalidateRefresh();
    if (login) {
      // The SDK may still install and announce the old session before its promise settles.
      login.cancelled = true;
      emit({ status: 'loading', message: 'Завершаем предыдущий вход…' });
      return;
    }
    emit({ status: 'signed_out', message });
  }

  async function refresh(quiet = false, expectedId) {
    if (destroyed || signingOut || login) return;
    if (needsSignIn) return signedOut('Войдите снова, чтобы продолжить.');
    const request = invalidateRefresh();
    const current = () => !destroyed && request === revision && !signingOut;
    if (!quiet) emit({ status: 'loading' });
    try {
      const session = await client.auth.getSession();
      if (!current()) return;
      if (session.error) {
        emit({ status: 'error', message: 'Не удалось проверить сеанс. Проверьте подключение и повторите попытку.' });
        return;
      }
      if (!session.data.session) return signedOut();
      const sessionId = session.data.session.user?.id;
      if (!sessionId || (expectedId && sessionId !== expectedId)) throw new Error('Session changed');
      const marker = sessionMarker(session.data.session);
      if (quiet && visibleAccountId && (sessionId !== visibleAccountId || visibleSession !== marker))
        emit({ status: 'loading' });
      observedAccounts.add(sessionId);

      const verified = await client.auth.getUser();
      if (!current()) return;
      if (verified.error || !verified.data.user) {
        if (!verified.data.user && (!verified.error || [401, 403].includes(verified.error.status))) {
          return signedOut('Сеанс завершён. Войдите снова, чтобы продолжить.');
        }
        emit({ status: 'error', message: 'Не удалось подтвердить учётную запись. Проверьте подключение и повторите попытку.' });
        return;
      }

      const user = verified.data.user;
      if (user.id !== sessionId) throw new Error('Session changed');
      const result = await client.from('profiles').select('id,name,role,active').eq('id', user.id).single();
      if (!current()) return;
      if (result.error || !result.data || (result.data.id != null && result.data.id !== user.id)) {
        emit({ status: 'error', message: 'Профиль недоступен. Повторите попытку или попросите владельца проверить доступ.' });
        return;
      }
      if (!ROLES.has(result.data.role)) {
        emit({ status: 'error', message: 'Для учётной записи не настроена подходящая роль. Попросите владельца проверить доступ.' });
        return;
      }
      if (result.data.active === false) {
        emit({ status: 'error', message: 'Доступ отключён. Попросите владельца проверить учётную запись.' });
        return;
      }
      visibleSession = marker;
      emit({ status: 'ready', user, profile: { id: user.id, name: String(result.data.name || ''), role: result.data.role,
        ...(typeof user.app_metadata?.mechanic_color === 'string' && { color: user.app_metadata.mechanic_color }) } });
    } catch {
      if (current()) emit({ status: 'error', message: 'Не удалось открыть учётную запись. Проверьте подключение и повторите попытку.' });
    }
  }

  function authChanged(event, session) {
    if (destroyed) return;
    if (event === 'SIGNED_OUT') return signedOut();
    if (signingOut || event === 'INITIAL_SESSION' || (needsSignIn && !login)) return;
    const id = session?.user?.id;
    const startsSession = event === 'SIGNED_IN' || event === 'PASSWORD_RECOVERY';
    // An account can be signed out before its scheduled getSession() has returned.
    const alreadySeen = observedAccounts.has(id);
    if (id) observedAccounts.add(id);
    if (status === 'signed_out' && !login) {
      // On tab focus the SDK also emits SIGNED_IN for a restored session.
      if (!startsSession || (event === 'SIGNED_IN' && alreadySeen)) return;
    }
    invalidateRefresh();
    // A recovery link starts a distinct session even for the same account.
    // A routine refresh or a focus notification should keep mounted tabs.
    const sameSession = event !== 'PASSWORD_RECOVERY' && Boolean(visibleAccountId && visibleAccountId === id)
      && visibleSession !== undefined && visibleSession === sessionMarker(session);
    if (!sameSession) emit({ status: 'loading' });
    if (login) {
      if (!id || (login.userId && login.userId !== id)) login.cancelled = true;
      else login.userId = id;
      if (startsSession && login.previousId && login.previousId !== id) login.switched = true;
      return;
    }
    // The SDK shares a lock between notifications and session reads.
    scheduled = setTimeout(() => refresh(sameSession, id), 0);
  }

  async function exchangeCredentials(identifier, password, attempt) {
    if (identifier.toLowerCase().endsWith('@accounts.garage.invalid')) return { error: 'Неверное имя, почта или пароль.' };
    if (identifier.includes('@')) {
      const result = await client.auth.signInWithPassword({ email: identifier, password });
      return result.error ? { error: authErrorMessage(result.error) } : { userId: result.data?.user?.id };
    }
    const { data, error } = await client.functions.invoke('garage-accounts', {
      body: { action: 'login', identifier, password },
    });
    if (destroyed || attempt.switched) return {};
    if (error) {
      const status = error.context?.status;
      if (status === 401 || status === 400) return { error: 'Неверное имя или пароль.' };
      if (status === 429) return { error: authErrorMessage({ status }) };
      return { error: 'Не удалось войти по имени. Проверьте подключение или войдите по электронной почте.' };
    }
    if (attempt.cancelled) return {};
    if (!data?.access_token || !data?.refresh_token) throw new Error('Session unavailable');
    if (attempt.userId) {
      // Check the returned identity without installing it over another tab's session.
      const verified = await client.auth.getUser(data.access_token);
      if (destroyed || attempt.cancelled || attempt.switched || verified.error ||
          verified.data?.user?.id !== attempt.userId) return {};
    }
    const result = await client.auth.setSession({ access_token: data.access_token, refresh_token: data.refresh_token });
    if (result.error) throw result.error;
    return { userId: result.data?.user?.id };
  }

  return {
    refresh,
    async start() {
      if (subscription || destroyed) return;
      const result = client.auth.onAuthStateChange(authChanged);
      subscription = result.data.subscription;
      await refresh();
    },
    /** @returns {Promise<{ error?: string } | undefined>} */
    async signIn(identifier, password) {
      if (login || signingOut || destroyed) return;
      invalidateRefresh();
      const attempt = { previousId: visibleAccountId, userId: null, switched: false, cancelled: false };
      login = attempt;
      let result;
      try {
        result = await exchangeCredentials(identifier, password, attempt);
      } catch {
        result = { error: 'Не удалось войти. Проверьте подключение и повторите попытку.' };
      } finally {
        login = null;
      }
      if (destroyed) return;
      if (!attempt.cancelled && result.error && !attempt.userId) return { error: result.error };
      const conflictingUsers = attempt.userId && result.userId && attempt.userId !== result.userId;
      // A signed-out login requires the credential result. A successful setSession may only emit TOKEN_REFRESHED.
      if (attempt.cancelled || conflictingUsers || (!attempt.switched && !result.userId)) {
        needsSignIn = true;
        const message = result.error || 'Во время входа учётная запись изменилась. Войдите снова.';
        if (!signingOut) signedOut(message);
        return { error: message };
      }
      needsSignIn = false;
      await refresh(false, attempt.userId || result.userId);
      return {};
    },
    async signOut() {
      if (signingOut || destroyed) return;
      signingOut = true;
      if (login) login.cancelled = true;
      invalidateRefresh();
      emit({ status: 'loading', message: 'Выполняется выход…' });
      try {
        const result = await client.auth.signOut({ scope: 'local' });
        if (result.error) {
          emit({ status: 'error', message: 'Не удалось выйти. Повторите попытку, прежде чем оставить это устройство.' });
          return;
        }
        signedOut();
      } catch {
        emit({ status: 'error', message: 'Не удалось выйти. Проверьте подключение и повторите попытку.' });
      } finally {
        signingOut = false;
      }
    },
    destroy() {
      destroyed = true;
      invalidateRefresh();
      subscription?.unsubscribe();
    }
  };
}
