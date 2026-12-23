import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthController } from '../src/auth.js';

function setup(signedIn = true) {
  let listener;
  let user = signedIn ? { id: 'owner' } : null;
  let token;
  const events = [];
  const firstProfile = Promise.withResolvers();
  const firstRead = Promise.withResolvers();
  const nextReady = Promise.withResolvers();
  const client = {
    auth: {
      onAuthStateChange(callback) {
        listener = callback;
        return { data: { subscription: { unsubscribe() { listener = null; } } } };
      },
      async getSession() { return { data: { session: user ? { user, access_token: token } : null } }; },
      async getUser() { return { data: { user } }; },
    },
    from() {
      return { select: () => ({ eq: (_, id) => ({
        single() {
          if (id !== 'owner') return { data: { id, role: 'mechanic', active: true } };
          firstRead.resolve();
          return firstProfile.promise;
        },
      }) }) };
    },
  };
  const controller = createAuthController(client, { onChange(state) {
    events.push(state.status === 'ready' ? state.profile.id : state.status);
    if (state.profile?.id === 'mechanic') nextReady.resolve();
  } });
  return {
    client, controller, events, started: firstRead.promise, ready: nextReady.promise,
    change(event, id, accessToken) {
      user = id ? { id } : null;
      token = accessToken;
      listener?.(event, id ? { user, access_token: token } : null);
    },
    release() { firstProfile.resolve({ data: { id: 'owner', role: 'admin', active: true } }); },
  };
}

test('a session switch immediately supersedes an owner profile finishing before the scheduled SDK refresh', async t => {
  const app = setup();
  t.after(() => app.controller.destroy());
  const pending = app.controller.start();
  await app.started;
  app.change('SIGNED_IN', 'mechanic');
  app.release();
  await pending;
  await app.ready;
  assert.equal(app.events.at(-1), 'mechanic');
  assert.equal(app.events.includes('owner'), false);
});

test('signing out or destroying the workspace discards a pending profile and any scheduled refresh', async () => {
  for (const action of ['signOut', 'destroy']) {
    const app = setup();
    const pending = app.controller.start();
    await app.started;
    app.change('SIGNED_IN', 'mechanic');
    if (action === 'signOut') app.change('SIGNED_OUT');
    else app.controller.destroy();
    app.release();
    await pending;
    assert.equal(app.events.at(-1), action === 'signOut' ? 'signed_out' : 'loading');
    assert.equal(app.events.includes('owner'), false);
    app.controller.destroy();
  }
});

test('switches during the profile check after a manual login also discard the old account', async t => {
  const app = setup(false);
  t.after(() => app.controller.destroy());
  await app.controller.start();
  app.client.auth.signInWithPassword = async () => {
    app.change('SIGNED_IN', 'owner');
    return { data: { user: { id: 'owner' } } };
  };
  const pending = app.controller.signIn('fixture@example.invalid', 'synthetic');
  await app.started;
  app.change('SIGNED_IN', 'mechanic');
  app.release();
  await pending;
  assert.equal(app.events.includes('owner'), false);
  await app.ready;
  assert.equal(app.events.at(-1), 'mechanic');
});

test('a different account in a recovery event clears the old workspace synchronously', async t => {
  const app = setup();
  t.after(() => app.controller.destroy());
  app.release();
  await app.controller.start();
  assert.equal(app.events.at(-1), 'owner');
  app.change('PASSWORD_RECOVERY', 'mechanic');
  assert.equal(app.events.at(-1), 'loading');
  await app.ready;
  assert.equal(app.events.at(-1), 'mechanic');
});

test('a passive renewal after ordinary sign-out cannot authenticate a rejected email or name login', async () => {
  for (const identifier of ['mechanic@example.invalid', 'Механик']) {
    const app = setup();
    app.release();
    await app.controller.start();
    app.change('SIGNED_OUT');
    app.events.length = 0;
    const exchange = Promise.withResolvers();
    app.client.auth.signInWithPassword = () => exchange.promise;
    app.client.functions = { invoke: () => exchange.promise };
    const attempt = app.controller.signIn(identifier, 'synthetic');
    app.change('TOKEN_REFRESHED', 'owner');
    exchange.resolve({ error: { code: 'invalid_credentials', context: { status: 401 } } });
    const result = await attempt;
    assert.equal(app.events.at(-1), 'signed_out');
    assert.equal(app.events.includes('owner'), false);
    assert.match(result.error, /Неверн/);
    app.controller.destroy();
  }
});

test('passive renewal cannot reverse sign-out, but another verified sign-in can start a session', async t => {
  const app = setup();
  t.after(() => app.controller.destroy());
  app.release();
  await app.controller.start();
  app.change('SIGNED_OUT');
  app.change('TOKEN_REFRESHED', 'owner');
  app.change('SIGNED_IN', 'owner'); // The SDK restores the same session on focus.
  assert.equal(app.events.at(-1), 'signed_out');
  app.change('SIGNED_IN', 'mechanic');
  await app.ready;
  assert.equal(app.events.at(-1), 'mechanic');
});

test('a restored session during a failed login cannot substitute for the credential response', async () => {
  for (const identifier of ['mechanic@example.invalid', 'Механик']) {
    const app = setup();
    app.release();
    await app.controller.start();
    app.change('SIGNED_OUT');
    app.events.length = 0;
    const exchange = Promise.withResolvers();
    app.client.auth.signInWithPassword = () => exchange.promise;
    app.client.functions = { invoke: () => exchange.promise };
    const attempt = app.controller.signIn(identifier, 'synthetic');
    app.change('SIGNED_IN', 'owner');
    exchange.resolve({ error: { code: 'invalid_credentials', context: { status: 401 } } });
    const result = await attempt;
    assert.equal(app.events.at(-1), 'signed_out');
    assert.equal(app.events.includes('owner'), false);
    assert.match(result.error, /Неверн/);
    app.controller.destroy();
  }
});

test('a session ended during its first profile lookup cannot be reopened on focus', async t => {
  const app = setup();
  t.after(() => app.controller.destroy());
  const starting = app.controller.start();
  await app.started;
  app.change('SIGNED_OUT');
  app.release();
  await starting;
  app.change('SIGNED_IN', 'owner');
  assert.equal(app.events.at(-1), 'signed_out');
});

test('sign-out also covers an announced account whose session read is still pending', async t => {
  const app = setup(false);
  t.after(() => app.controller.destroy());
  await app.controller.start();
  app.change('SIGNED_IN', 'mechanic');
  await app.ready;
  const started = Promise.withResolvers();
  const session = Promise.withResolvers();
  app.client.auth.getSession = () => {
    started.resolve();
    return session.promise;
  };
  app.change('SIGNED_IN', 'owner');
  await started.promise;
  app.change('SIGNED_OUT');
  session.resolve({ data: { session: { user: { id: 'owner' } } } });
  app.change('TOKEN_REFRESHED', 'owner');
  app.change('SIGNED_IN', 'owner');
  assert.equal(app.events.at(-1), 'signed_out');
  assert.equal(app.events.includes('owner'), false);
});

test('a late successful name login must match a session announced while waiting for credentials', async () => {
  for (const event of ['SIGNED_IN', 'TOKEN_REFRESHED']) {
    for (const id of ['owner', 'mechanic']) {
      const app = setup();
      app.release();
      await app.controller.start();
      app.change('SIGNED_OUT');
      app.events.length = 0;
      const response = Promise.withResolvers();
      app.client.functions = { invoke: () => response.promise };
      let installs = 0;
      app.client.auth.getUser = async token => ({ data: { user: { id: token ? id : 'owner' } } });
      app.client.auth.setSession = async () => {
        installs++;
        app.change('SIGNED_IN', id);
        return { data: { user: { id } } };
      };
      const pending = app.controller.signIn('Fixture', 'synthetic');
      app.change(event, 'owner');
      response.resolve({ data: { access_token: 'fixture', refresh_token: 'fixture' } });
      await pending;
      assert.equal(installs, id === 'owner' ? 1 : 0);
      assert.equal(app.events.at(-1), id === 'owner' ? 'owner' : 'signed_out');
      app.controller.destroy();
    }
  }
});

test('a successful name login can renew its own session before setSession resolves', async t => {
  const app = setup(false);
  t.after(() => app.controller.destroy());
  await app.controller.start();
  app.client.functions = { invoke: async () => ({ data: { access_token: 'fixture', refresh_token: 'fixture' } }) };
  app.client.auth.setSession = async () => {
    app.change('TOKEN_REFRESHED', 'mechanic');
    return { data: { user: { id: 'mechanic' } } };
  };
  const result = await app.controller.signIn('Fixture', 'synthetic');
  assert.equal(result.error, undefined);
  assert.equal(app.events.at(-1), 'mechanic');
});

test('renewing the same account rechecks it without tearing down the workspace', async t => {
  const app = setup();
  t.after(() => app.controller.destroy());
  app.release();
  await app.controller.start();
  const verified = Promise.withResolvers();
  app.client.auth.getUser = async () => {
    verified.resolve();
    return { data: { user: { id: 'owner' } } };
  };
  app.change('TOKEN_REFRESHED', 'owner');
  assert.deepEqual(app.events, ['loading', 'owner']);
  await verified.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.events, ['loading', 'owner', 'owner']);
});

test('a different session of the same account clears the workspace while token rotation preserves it', async t => {
  const app = setup();
  t.after(() => app.controller.destroy());
  const token = (session_id, exp) => 'fixture.' + Buffer.from(JSON.stringify({ session_id, exp })).toString('base64url') + '.fixture';
  const verify = async (event, sessionId, expiry) => {
    const checked = Promise.withResolvers();
    app.client.auth.getUser = async () => {
      checked.resolve();
      return { data: { user: { id: 'owner' } } };
    };
    app.change(event, 'owner', token(sessionId, expiry));
    const eventNow = app.events.at(-1);
    await checked.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.events.at(-1), 'owner');
    return eventNow;
  };
  app.change('SIGNED_IN', 'owner', token('first-session', 1000));
  app.release();
  await app.controller.start();
  assert.equal(await verify('TOKEN_REFRESHED', 'first-session', 2000), 'owner');
  assert.equal(await verify('SIGNED_IN', 'different-session', 2100), 'loading');
});

test('a cancelled exchange must drain before another attempt and cannot reopen the signed-out workspace', async () => {
  for (const method of ['signInWithPassword', 'setSession']) {
    for (const event of ['SIGNED_OUT', 'SIGNED_IN']) {
      const app = setup(false);
      await app.controller.start();
      const started = Promise.withResolvers();
      const finish = Promise.withResolvers();
      let attempts = 0;
      app.client.functions = { invoke: async () => ({ data: { access_token: 'fixture', refresh_token: 'fixture' } }) };
      app.client.auth[method] = async () => {
        const id = ++attempts === 1 ? 'owner' : 'mechanic';
        started.resolve();
        await finish.promise;
        // The SDK updates its session and notifies listeners before its promise resolves.
        app.change('SIGNED_IN', id);
        return { data: { user: { id } } };
      };
      const login = () => app.controller.signIn(method === 'setSession' ? 'Test' : 'test@example.invalid', 'synthetic');
      app.release();
      const pending = login();
      await started.promise;
      app.change(event, event === 'SIGNED_OUT' ? null : 'mechanic');
      await login();
      assert.equal(attempts, 1);
      finish.resolve();
      await pending;
      app.change('TOKEN_REFRESHED', 'owner');
      await app.controller.refresh();
      assert.equal(app.events.at(-1), 'signed_out');
      assert.equal(app.events.includes('owner'), false);
      const originalLogin = app.client.auth.signInWithPassword;
      app.client.auth.signInWithPassword = async () => {
        app.change('TOKEN_REFRESHED', 'owner');
        return { error: { code: 'invalid_credentials' } };
      };
      await app.controller.signIn('fixture@example.invalid', 'synthetic');
      assert.equal(app.events.at(-1), 'signed_out');
      assert.equal(app.events.includes('owner'), false);
      app.client.auth.signInWithPassword = originalLogin;
      await login();
      assert.equal(attempts, 2);
      assert.equal(app.events.at(-1), 'mechanic');
      app.controller.destroy();
    }
  }
});

test('a superseded name login cannot install its session, even on a late success', async () => {
  for (const failed of [false, true]) {
    const app = setup();
    app.release();
    await app.controller.start();
    const response = Promise.withResolvers();
    let installed = false;
    app.client.functions = { invoke: () => response.promise };
    app.client.auth.setSession = () => { installed = true; };
    const pending = app.controller.signIn('Fixture', 'synthetic');
    app.change('SIGNED_IN', 'mechanic');
    assert.equal(app.events.at(-1), 'loading');
    response.resolve(failed ? { error: { context: { status: 401 } } }
      : { data: { access_token: 'fixture', refresh_token: 'fixture' } });
    const result = await pending;
    assert.equal(installed, false);
    assert.equal(result?.error, undefined);
    assert.equal(app.events.at(-1), 'mechanic');
    app.controller.destroy();
  }
});

test('mismatched SDK session, verified user or profile never reaches ready', async () => {
  for (const mismatch of ['session', 'profile']) {
    const app = setup();
    app.release();
    if (mismatch === 'session') app.client.auth.getUser = async () => ({ data: { user: { id: 'mechanic' } } });
    else app.client.from = () => ({ select: () => ({ eq: () => ({
      single: () => ({ data: { id: 'different', role: 'admin', active: true } }),
    }) }) });
    await app.controller.start();
    assert.deepEqual(app.events, ['loading', 'error']);
    app.controller.destroy();
  }
});

test('local sign-out still wins if its request outlasts the cancelled sign-in', async t => {
  const app = setup(false);
  t.after(() => app.controller.destroy());
  app.release();
  await app.controller.start();
  const login = Promise.withResolvers();
  const logout = Promise.withResolvers();
  app.client.auth.signInWithPassword = async () => {
    await login.promise;
    app.change('SIGNED_IN', 'owner');
    return { data: { user: { id: 'owner' } } };
  };
  app.client.auth.signOut = () => logout.promise;
  const entering = app.controller.signIn('fixture@example.invalid', 'synthetic');
  const leaving = app.controller.signOut();
  login.resolve();
  await entering;
  logout.resolve({});
  await leaving;
  app.change('TOKEN_REFRESHED', 'owner');
  await app.controller.refresh();
  assert.equal(app.events.at(-1), 'signed_out');
  assert.equal(app.events.includes('owner'), false);
});
