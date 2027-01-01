// Browser-test fixture only. The public build does not include this module.
export function createClient() {
  const fixture = globalThis.__garageTest || {};
  const ledgerRpc = globalThis.__garageCreateLedgerFake?.(fixture);
  const calls = globalThis.__garageCalls = [];
  const listeners = new Set();
  const channels = new Set();
  const user = { email: fixture.email || 'garage-test@example.invalid', new_email: fixture.pendingEmail,
    id: fixture.userId || '11111111-1111-4111-8111-111111111111', app_metadata: fixture.appMetadata || {} };
  let session = fixture.signedIn === false ? null : { user };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms || 0));
  const emit = (event, next = session) => {
    session = next;
    for (const callback of listeners) callback(event, session);
  };

  globalThis.__garageAuth = {
    signOut: () => emit('SIGNED_OUT', null),
    signIn: () => emit('SIGNED_IN', { user }),
    switchMechanic(id) {
      user.id = id;
      fixture.profile = { id, name: 'Механик', role: 'mechanic', active: true };
      emit('SIGNED_IN', { user });
    },
    refresh: () => emit('TOKEN_REFRESHED', session),
    recover(id, nextProfile) {
      fixture.profile = nextProfile;
      emit('PASSWORD_RECOVERY', { user: { id } });
    },
  };

  const profile = async () => {
    const row = fixture.profile === undefined
      ? { name: 'Test Owner', role: 'admin' } : fixture.profile;
    const error = fixture.profileError;
    await pause(fixture.profileDelay);
    if (fixture.switchDuringProfile) {
      const { id, profile: next } = fixture.switchDuringProfile;
      delete fixture.switchDuringProfile;
      fixture.profile = next;
      emit('SIGNED_IN', { user: { id } });
    }
    return { data: row, error: error ? { message: error } : null };
  };

  // These records are synthetic fixtures, never copies of uploaded business data.
  const clone = value => JSON.parse(JSON.stringify(value));
  const orders = clone(fixture.orders || []);
  const managerIntakes = clone(fixture.managerIntakes || []);
  const sheetSources = clone(fixture.sheetSources || []);
  const sheetReviews = clone(fixture.sheetReviews || {});
  const sheetReaderSecrets = new Map();
  const staff = clone(fixture.staff || [
    { id: user.id, name: 'Test Mechanic' },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Other Mechanic' },
  ]);
  const accounts = clone(fixture.accounts || []);
  const mechanicRates = clone(fixture.mechanicRates || []);
  const fixtureSession = { access_token: 'fixture-access', refresh_token: 'fixture-refresh' };
  const receipts = new Map();
  const ownerNotes = new Map();
  const timelines = new Map();
  const inlineCheckedOrders = new Set();
  const inlineChecks = new Map();
  const pricing = new Map();
  const payouts = new Map();
  const payHistory = clone(fixture.payHistory || {});
  const errorCounts = new Map();
  let serial = 0;
  let lostCreateResponse = false;
  let lostSheetRegisterResponse = false;
  let lostSheetReaderResponse = false;
  let lostCompletionResponse = false;
  const lostInlineResponses = new Set();
  const currentRole = () => (fixture.profile === undefined ? 'admin' : fixture.profile?.role);
  const errorResult = (message, code = 'P0001') => ({ data: null, error: { message, code } });
  const workName = code => ({ W01: 'капот полностью', W02: 'Бампер', W10: 'Стойки лобового (2шт)', W13: 'Зеркала', W19: 'тонировка задней полусферы (5%,15%)' }[code] || code);
  const memberName = id => staff.find(row => row.id === id)?.name || (id === user.id ? fixture.profile?.name : '') || 'Механик';
  function members(task) {
    if (task.participants) return clone(task.participants);
    const ids = task.mechanic_ids || [task.working_mechanic_id || task.assigned_to].filter(Boolean);
    const status = { pending: 'assigned', in_progress: 'working', blocked: 'blocked', completed: 'confirmed' }[task.status] || 'assigned';
    return ids.map(mechanic_id => ({ mechanic_id, name: memberName(mechanic_id), status, confirmed_at: task.completed_at || null }));
  }
  const isWrapping = task => /^W(0[1-9]|1[0-8])$/.test(task.work_code) && task.status !== 'cancelled';
  const ownStage = task => Object.values(task.stages || {}).some(stage =>
    stage.participants.some(person => person.mechanic_id === user.id));
  const taskVisible = task => members(task).some(person => person.mechanic_id === user.id) || ownStage(task);
  function stagesFor(task, order) {
    if (!isWrapping(task)) return undefined;
    const open = currentRole() === 'mechanic' && order.status === 'published' && workflow(order).state !== 'review';
    const entries = ['prep', 'heat'].map(stage => {
      const state = task.stages?.[stage];
      const participants = clone(state?.participants || []);
      const me = participants.find(person => person.mechanic_id === user.id);
      return [stage, {participants, can_check_work: open && !me && state?.can_check_work !== false,
        can_uncheck_work: open && !!me && (state?.can_uncheck_work ?? me.confirmation_origin === 'mechanic')}];
    });
    return Object.fromEntries(entries);
  }
  function readable(task, order) {
    const participants = members(task).map(person => {
      const color = person.color || staff.find(row => row.id === person.mechanic_id)?.color;
      return { ...person, color: /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#718096' };
    });
    const me = participants.find(person => person.mechanic_id === user.id);
    const can_see_notes = currentRole() === 'admin' || Boolean(me);
    const can_check_work = currentRole() === 'mechanic' && order.status === 'published' &&
      workflow(order).state !== 'review' && task.status !== 'cancelled' &&
      (order.source === 'manager' || !!me) && me?.status !== 'confirmed';
    const can_uncheck_work = currentRole() === 'mechanic' && order.status === 'published' &&
      ['available', 'active'].includes(workflow(order).state) && task.status === 'completed' &&
      me?.status === 'confirmed' && inlineChecks.has(task.id + ':' + user.id);
    return { ...clone(task), stages: stagesFor(task, order), participants, my_status: me?.status || null, can_see_notes, can_check_work,
      can_uncheck_work,
      roster_locked: participants.some(person => person.status === 'confirmed'),
      notes: can_see_notes ? clone(task.notes || []) : [], blocker_reason: can_see_notes ? task.blocker_reason : '' };
  }
  function workflow(order) {
    const tasks = order.tasks || [];
    const activeTask = tasks.find(task => ['in_progress', 'blocked'].includes(task.status));
    const activeMember = activeTask && members(activeTask).find(member => ['working', 'blocked'].includes(member.status));
    return order.vehicle_workflow ||= {
      state: order.status === 'published' ? (activeTask ? 'active' : 'available') : order.status,
      holder_id: activeTask?.working_mechanic_id || activeMember?.mechanic_id || null,
      origin: activeTask ? 'existing_work' : null, taken_at: null, handed_at: null, handoff_note: '', handoff_tasks: [],
    };
  }
  function readableWorkflow(order, tasks) {
    tasks = tasks.filter(task => !['OPS_PREP', 'OPS_HEAT'].includes(task.work_code));
    const current = workflow(order);
    const owner = currentRole() === 'admin';
    const mine = current.holder_id === user.id;
    const completed = tasks.filter(task => task.status === 'completed').length;
    const unfinished = tasks.filter(task => !['completed', 'cancelled'].includes(task.status)).length;
    const can_submit = !owner && order.status === 'published' && current.state !== 'review' &&
      tasks.some(task => task.status !== 'cancelled' && (ownStage(task) ||
        members(task).some(person => person.mechanic_id === user.id && person.status === 'confirmed')));
    return { ...clone(current), holder_name: current.holder_id ? memberName(current.holder_id) : null,
      can_submit,
      ...(can_submit && { has_unfinished_work: order.tasks.some(task => !['OPS_PREP', 'OPS_HEAT'].includes(task.work_code) &&
        !['completed', 'cancelled'].includes(task.status)) }),
      completed_count: completed, unfinished_count: unfinished,
      can_take: !owner && current.state === 'available' && tasks.some(task => task.status !== 'cancelled' &&
        (order.source === 'manager' && task.status !== 'completed' || taskVisible(task))),
      can_handoff: !owner && current.state === 'active' && mine,
      can_return: owner && current.state === 'review',
      can_close: owner && (current.state === 'review' || current.state === 'available' && !inlineCheckedOrders.has(order.id))
        && !unfinished && completed > 0,
      handed_by: owner || current.handed_by === user.id ? current.handed_by || null : null,
      handoff_note: owner || mine ? current.handoff_note : '',
      handoff_tasks: owner || mine ? (current.handoff_tasks || []).filter(snapshot => tasks.some(task => task.id === snapshot.id)) : [],
      return_note: owner || mine || current.origin === 'inline' && current.handed_by === user.id ? current.return_note || '' : '',
    };
  }
  function withTaskPricing(summary) {
    const itemKey = 'tasks' in summary ? 'tasks' : 'items';
    const items = (summary[itemKey] || []).map(item => {
      if (item.payout && payouts.has(item.task_id)) Object.assign(item.payout, clone(payouts.get(item.task_id)));
      const stored = pricing.get(item.task_id);
      const catalogue = item.catalogue_kopeks ?? (item.net_amount != null ? Math.round(item.net_amount * 100) : null);
      const override = stored ? stored.override_kopeks : item.override_kopeks ?? null;
      const effective = override ?? catalogue;
      const tax = effective !== null && item.net_amount != null ? Math.round(effective * (item.vat_rate ?? .2)) : null;
      return {...item, catalogue_kopeks: catalogue, effective_kopeks: effective,
        effective_tax_kopeks: tax, effective_gross_kopeks: tax !== null ? effective + tax : null,
        override_kopeks: override, private_comment: stored?.private_comment ?? item.private_comment ?? '',
        private_version: stored?.version ?? item.private_version ?? 0};
    });
    const total = items.every(item => item.effective_kopeks != null)
      ? items.reduce((sum, item) => sum + item.effective_kopeks, 0) : null;
    const tax = items.every(item => item.effective_tax_kopeks != null)
      ? items.reduce((sum, item) => sum + item.effective_tax_kopeks, 0) : null;
    return {...summary, [itemKey]: items, effective_total_kopeks: total, effective_tax_kopeks: tax,
      effective_gross_kopeks: tax !== null && total !== null ? total + tax : null};
  }
  function orderFinancials(order, priceSummary) {
    const items = (order?.tasks || []).map(task => ({ task_id: task.id, work_code: task.work_code, status: 'needs_pricing' }));
    const summary = clone(priceSummary || fixture.financials || { status: 'needs_pricing', currency: 'BYN', tasks: items, totals: null });
    const cancelled = new Set((order?.tasks || []).filter(task => task.status === 'cancelled').map(task => task.id));
    if (summary.tasks) summary.tasks = summary.tasks.filter(task => !cancelled.has(task.task_id));
    return withTaskPricing(summary);
  }
  function reviewSnapshot(order) {
    const settlement = fixture.settlementOrders?.[order.id];
    const prices = fixture.reviewPrices?.find(row => row.order_id === order.id);
    const financials = settlement?.garage_order_financials || orderFinancials(order, prices && {
      status: 'priced', currency: 'BYN', tasks: prices.tasks.map(task => ({
        ...task, catalogue_kopeks: task.net_kopeks ?? null, override_kopeks: task.effective_kopeks ?? null,
      })),
    });
    const payroll = settlement?.garage_order_payroll || { applicable: false, historical: true };
    const requires_acknowledgement = financials.effective_total_kopeks == null ||
      order.tasks.some(task => task.status === 'completed' &&
        !financials.tasks?.some(item => item.task_id === task.id && item.effective_kopeks != null)) ||
      Boolean(payroll.applicable && (payroll.total_kopeks == null || payroll.missing_rates?.length));
    return { order_id: order.id, order_version: order.version,
      token: JSON.stringify([order.version, financials, payroll]), financials, payroll, requires_acknowledgement };
  }
  function recordTransition(order, action) {
    const events = timelines.get(order.id) || [];
    events.push({ action, created_at: new Date().toISOString() });
    timelines.set(order.id, events);
  }
  const visibleOrders = () => orders.flatMap(order => {
    const showAll = currentRole() === 'admin' || order.source === 'manager' && order.status === 'published';
    const tasks = (order.tasks || []).filter(task => showAll || taskVisible(task)).map(task => readable(task, order));
    const holding = order.status === 'published' && workflow(order).holder_id === user.id;
    return tasks.length || holding ? [{ ...clone(order), tasks, vehicle_workflow: readableWorkflow(order, tasks) }] : [];
  });
  globalThis.__garageOrderState = { orders, receipts, staff, managerIntakes };
  globalThis.__garageSheetState = { sources: sheetSources };
  globalThis.__garageBoardSignal = (row) => {
    for (const channel of channels) {
      for (const subscription of channel.subscriptions) {
        const { event, schema, table, filter } = subscription.options;
        if (subscription.type === 'postgres_changes' && ['*','UPDATE'].includes(event) && schema === 'public' &&
            table === 'garage_board_updates' && filter === 'recipient_id=eq.' + row.recipient_id) {
          subscription.callback({ eventType: 'UPDATE', schema, table, new: clone(row) });
        }
      }
    }
  };

  async function invoke(name, { body }) {
    if (name !== 'garage-accounts') throw new Error(`Unexpected fixture function: ${name}`);
    const { password, ...request } = body;
    calls.push({ method: 'invoke', functionName: name, ...request, suppliedPassword: Boolean(password) });
    const denied = (status, code) => ({ data: null, error: { message: code,
      context: new Response(JSON.stringify({ error: code, code }), { status }) } });
    if (body.action === 'login') {
      await pause(fixture.loginDelay);
      if (fixture.notificationDuringLogin) emit(fixture.notificationDuringLogin, { user });
      if (fixture.loginError || body.identifier !== fixture.loginName || password !== fixture.namePassword) {
        return denied(401, 'invalid_credentials');
      }
      return { data: fixtureSession, error: null };
    }
    if (body.action === 'register') return { data: { submitted: true }, error: null };
    if (!session || currentRole() !== 'admin') return denied(403, 'forbidden');
    if (body.action === 'list') return { data: { accounts: clone(accounts) }, error: null };
    if (body.action === 'create') {
      const id = crypto.randomUUID();
      accounts.push({ id, name: body.name, email: body.email ?? null, role: 'mechanic', active: true });
      staff.push({ id, name: body.name });
      return { data: { id }, error: null };
    }
    const account = accounts.find(person => person.id === body.id);
    if (account && body.action === 'update') {
      if (body.email !== undefined) account.email = body.email;
      return { data: { id: account.id }, error: null };
    }
    if (account?.pending && body.action === 'approve') {
      account.pending = false;
      account.active = true;
      return { data: { id: account.id }, error: null };
    }
    if (account && ['reject', 'delete'].includes(body.action)) {
      accounts.splice(accounts.indexOf(account), 1);
      return { data: { id: account.id }, error: null };
    }
    throw new Error(`Unexpected fixture action: ${body.action}`);
  }

  async function rpc(name, args = {}) {
    const authenticatedAtRequest = Boolean(session);
    const frozenSheetList = name === 'garage_sheet_pull_sources' && fixture.freezeSheetListSnapshot ? clone(sheetSources) : null;
    calls.push({ method: 'rpc', name, args: clone(args) });
    await pause(fixture.rpcDelays?.[name] ?? fixture.rpcDelay);
    const configuredError = fixture.rpcErrors?.[name];
    if (configuredError) {
      const count = errorCounts.get(name) || 0;
      errorCounts.set(name, count + 1);
      if (typeof configuredError === 'string' || count < (configuredError.times || 1)) {
        return errorResult(typeof configuredError === 'string' ? configuredError : configuredError.message, configuredError.code || 'P0001');
      }
    }
    if (!session && !(fixture.allowLateRpcResponse && authenticatedAtRequest)) return errorResult('Sign in to continue.', '42501');
    if (name==='garage_report_month' && fixture.legacyFinance) {
      return errorResult('Pre-journal schema', 'PGRST202');
    }
    if (globalThis.__garageRpcFixture) return globalThis.__garageRpcFixture(name, args);
    if (name === 'garage_submit_work' && fixture.invalidHandoffReplies?.length) {
      return { data: fixture.invalidHandoffReplies.shift(), error: null };
    }
    const owner = currentRole() === 'admin';
    if (name === 'garage_alfort_mirror') {
      if (!owner) return errorResult('Owner access required.', '42501');
      return { data: clone(fixture.alfortMirror ?? null), error: null };
    }
    if (name === 'garage_report_month') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const empty = { received: '0', spent: '0', count: 0 };
      return { data: { snapshot: 'empty', month: args.p_month, as_of: args.p_month, next: null,
        rows: [], totals: empty, selection: empty, staff: [], acts: [], results: [], expenses: [], pending: [] }, error: null };
    }
    if (name === 'garage_owner_preferences' || name === 'garage_save_owner_preference') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const key = 'fixture-preferences-' + user.id;
      const values = JSON.parse(localStorage.getItem(key) || JSON.stringify(fixture.ownerPreferences || {}));
      if (name === 'garage_owner_preferences') return { data: values, error: null };
      if (args.p_owner_id !== user.id) return errorResult('Owner access required.', '42501');
      values[args.p_key] = args.p_value;
      localStorage.setItem(key, JSON.stringify(values));
      return { data: null, error: null };
    }
    if (name === 'garage_permanently_delete_order') {
      if (!owner) return errorResult('Owner access required.', '42501');
      if (receipts.has(args.p_request_id)) return receipts.get(args.p_request_id).result;
      const list = args.p_custom ? fixture.customOrders || [] : orders;
      const index = list.findIndex(row => row.id === args.p_order_id);
      if (index < 0) return errorResult('Order unavailable.', '42501');
      if ((list[index].version ?? 1) !== args.p_expected_version) return errorResult('Order changed.', '40001');
      list.splice(index, 1);
      for (let i = managerIntakes.length - 1; i >= 0; i--) {
        if (managerIntakes[i].order_id === args.p_order_id) managerIntakes.splice(i, 1);
      }
      const result = { data: { order_id: args.p_order_id }, error: null };
      receipts.set(args.p_request_id, { result });
      return result;
    }
    if (name === 'garage_ledger_imports' && !ledgerRpc) return { data: [], error: null };
    if (name.startsWith('garage_pay_') && !owner) return errorResult('Owner access required.', '42501');
    if (name === 'garage_pay_worklist') return { data: (fixture.payWorklist || []).map(row =>
      clone({...row, ...payouts.get(row.task_id)})), error: null };
    if (name === 'garage_pay_history') return { data: clone(payHistory[args.p_task_id] || []), error: null };
    if (name.startsWith('garage_ledger_') && ledgerRpc) return ledgerRpc(name, args, owner);
    if (['garage_sheet_pull_sources', 'garage_connect_sheet_pull', 'garage_sheet_pull_reviews', 'garage_prepare_sheet_reader', 'garage_set_sheet_active'].includes(name)) {
      if (!owner) return errorResult('Owner access required.', '42501');
      if (name === 'garage_sheet_pull_sources') return { data: frozenSheetList || clone(sheetSources), error: null };
      if (name === 'garage_sheet_pull_reviews') return { data: clone(sheetReviews[args.p_source_id] || []), error: null };
      if (name === 'garage_connect_sheet_pull') {
        if (!args.p_name?.trim() || !/^[A-Za-z0-9_-]{20,200}$/.test(args.p_spreadsheet_id || '')
            || !Number.isSafeInteger(args.p_sheet_gid) || args.p_sheet_gid < 0 || args.p_sheet_gid > 2147483647) {
          return errorResult('Connection fields are invalid.');
        }
        let source = sheetSources.find(row => row.spreadsheet_id === args.p_spreadsheet_id && row.sheet_gid === args.p_sheet_gid);
        if (!source) {
          serial += 1;
          source = {
            id: `33333333-3333-4333-8333-${String(serial).padStart(12, '0')}`,
            name: args.p_name.trim(), spreadsheet_id: args.p_spreadsheet_id, sheet_gid: args.p_sheet_gid,
            mode: 'pull', reader_only: true, active: true, version: 1, last_success_at: null, last_error_code: null,
            review_count: 0, summary: {}, created_at: '2026-11-13T10:00:00Z',
          };
          sheetSources.push(source);
        }
        if (fixture.loseSheetRegisterResponseOnce && !lostSheetRegisterResponse) {
          lostSheetRegisterResponse = true;
          return errorResult('Network response was lost. Retry the same request.', 'NETWORK');
        }
        return { data: clone(source), error: null };
      }
      const source = sheetSources.find(row => row.id === args.p_source_id);
      if (!source) return errorResult('Connection not found.');
      if (name === 'garage_prepare_sheet_reader') {
        if (source.version === args.p_expected_version + 1 && sheetReaderSecrets.get(source.id) === args.p_secret) return { data: clone(source), error: null };
        if (source.version !== args.p_expected_version) return errorResult('This connection changed. Refresh and try again.', '40001');
        if (!/^[A-Za-z0-9_-]{43}$/.test(args.p_secret || '')) return errorResult('A reader key is required.');
        sheetReaderSecrets.set(source.id, args.p_secret);
        source.reader_only = true;
        source.version += 1;
        if (fixture.loseSheetReaderResponseOnce && !lostSheetReaderResponse) {
          lostSheetReaderResponse = true;
          return errorResult('Network response was lost. Retry the same request.', 'NETWORK');
        }
        return { data: clone(source), error: null };
      }
      if (source.version !== args.p_expected_version) return errorResult('This connection changed. Refresh and try again.', '40001');
      source.active = args.p_active;
      source.version += 1;
      return { data: clone(source), error: null };
    }
    if (name === 'garage_owner_creation_ready') {
      return { data: false, error: null };
    }
    if (name === 'garage_custom_orders') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const custom = fixture.customOrders || [];
      if (!args.p_order_id) return { data: clone(custom), error: null };
      const record = custom.find(item => item.id === args.p_order_id);
      return record ? { data: clone(record), error: null } : errorResult('Order unavailable.', '42501');
    }
    if (name === 'garage_owner_order_note' || name === 'garage_save_owner_order_note') {
      const source = args.p_custom ? fixture.customOrders || [] : orders;
      if (!owner || !source.some(order => order.id === args.p_order_id)) return errorResult('Order unavailable.', '42501');
      const key = JSON.stringify([args.p_custom, args.p_order_id]);
      const saved = ownerNotes.get(key) || { note: '', version: 0 };
      if (name === 'garage_owner_order_note') return { data: clone(saved), error: null };
      const fingerprint = JSON.stringify({ name, ...args });
      const prior = receipts.get(args.p_request_id);
      if (prior) return prior.fingerprint === fingerprint ? clone(prior.result) : errorResult('Request ID already used.');
      if (saved.version !== args.p_expected_version) return errorResult('Order note changed.', '40001');
      const data = { note: args.p_note, version: saved.version + 1 };
      const result = { data, error: null };
      ownerNotes.set(key, data);
      receipts.set(args.p_request_id, { fingerprint, result });
      return clone(result);
    }
    if (name === 'garage_list_orders') return { data: visibleOrders(), error: null };
    if (name === 'garage_mechanic_week_order') {
      const { data: week } = await rpc('garage_mechanic_week', { p_start: args.p_start });
      const available = week?.visits.some(v => v.id === args.p_order_id && !v.custom && v.can_work);
      return { data: available ? visibleOrders().filter(o => o.id === args.p_order_id) : [], error: null };
    }
    if (name === 'garage_my_statement') return {data: clone(fixture.statement || {accruals:[],payouts:[],unpaid:[]}), error:null};
    if (name === 'garage_mechanic_week' || name === 'garage_save_mechanic_calendar') {
      if (currentRole() !== 'mechanic') return errorResult('Mechanic required', '42501');
      const settings = fixture.calendarPreference ||= { layout: 'rows', version: 0 };
      if (name === 'garage_save_mechanic_calendar') {
        if (args.p_mechanic_id !== user.id) return errorResult('Wrong mechanic', '42501');
        if (settings.version !== args.p_expected_version) return errorResult('Another device', '40001');
        settings.layout = args.p_layout;
        settings.version++;
        return { data: clone(settings), error: null };
      }
      const start = Date.parse(args.p_start);
      const allowed = visibleOrders();
      const visits = (fixture.calendar || []).filter(visit =>
        Date.parse(visit.day) >= start && Date.parse(visit.day) < start + 7 * 86400000
      ).map(visit => {
        const order = !visit.custom && allowed.find(o => o.id === visit.id);
        const can_work = !!order && order.status === 'published' && order.vehicle_workflow.state !== 'review';
        const personal = can_work && order.vehicle_workflow.can_submit;
        const status = order && order.vehicle_workflow.state === 'review' ? 'review'
          : personal && visit.status === 'planned' ? 'work' : visit.status;
        return { ...visit, can_work, personal, status };
      });
      return { data: clone({ ...settings, visits }), error: null };
    }
    if (name === 'garage_order_timeline') {
      const order = visibleOrders().find(item => item.id === args.p_order_id);
      if (!order) return errorResult('Order unavailable.', '42501');
      return { data: { order_id: order.id, status: order.status, closed_at: order.closed_at || null,
        events: clone(timelines.get(order.id) || []) }, error: null };
    }
    if (name === 'garage_review_snapshot') {
      const order = orders.find(item => item.id === args.p_order_id);
      if (!owner || !order) return errorResult('Owner access required.', '42501');
      return { data: clone(reviewSnapshot(order)), error: null };
    }
    if (name === 'garage_owner_review_prices') return owner
      ? { data: clone((fixture.reviewPrices || []).filter(row => args.p_order_ids?.includes(row.order_id))), error: null }
      : errorResult('Owner access required.', '42501');
    if (name === 'garage_owner_gift_offer') return owner ? { data: clone(fixture.giftOffer || null), error: null } : errorResult('Owner access required.', '42501');
    if (name === 'garage_manager_intakes') return owner ? { data: clone(managerIntakes), error: null } : errorResult('Owner access required.', '42501');
    if (name === 'garage_update_profile_name') {
      fixture.profile = { ...(await profile()).data, name: args.p_name.trim() };
      return { data: fixture.profile.name, error: null };
    }
    if (name === 'garage_mechanic_rates' || name === 'garage_save_mechanic_rate') {
      if (!owner) return errorResult('Owner access required.', '42501');
      if (name === 'garage_mechanic_rates') return { data: clone(mechanicRates), error: null };
      const row = mechanicRates.find(item => item.mechanic_id === args.p_mechanic_id && item.effective_date === args.p_effective_date);
      if ((row?.rate_bp ?? null) !== args.p_expected_rate_bp) return errorResult('Rate changed.', '40001');
      if (row) row.rate_bp = args.p_rate_bp;
      else mechanicRates.push({ mechanic_id: args.p_mechanic_id, name: memberName(args.p_mechanic_id),
        effective_date: args.p_effective_date, rate_bp: args.p_rate_bp });
      return { data: null, error: null };
    }
    if (name === 'garage_staff') return owner ? { data: clone(staff), error: null } : errorResult('Owner access required.', '42501');
    const settlementOrder = fixture.settlementOrders?.[args.p_order_id];
    if (settlementOrder && Object.hasOwn(settlementOrder, name)) {
      return owner ? { data: clone(settlementOrder[name]), error: null } : errorResult('Owner access required.', '42501');
    }
    if (name === 'garage_order_financials') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const order = orders.find(item => item.id === args.p_order_id);
      return { data: orderFinancials(order), error: null };
    }
    if (name === 'garage_quote_order') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const count = args.p_tasks?.length || 0;
      return { data: withTaskPricing(clone(fixture.quote || { status: 'priced', currency: 'BYN', net_amount: count * 100, vat_amount: count * 20, gross_amount: count * 120,
        items: (args.p_tasks || []).map(task => ({ task_id: task.id || null, work_code: task.work_code, status: 'priced', net_amount: 100, vat_amount: 20, gross_amount: 120 })) })), error: null };
    }
    const request = args.p_request_id;
    const fingerprint = JSON.stringify({ name, ...args });
    if (request && receipts.has(request)) {
      const receipt = receipts.get(request);
      return receipt.fingerprint === fingerprint ? clone(receipt.result) : errorResult('Request ID was already used for another action.');
    }
    // Translate the team editor payload to the same synthetic order store used by the legacy scenarios.
    if (name === 'garage_save_team_order') {
      const mode = args.p_mode;
      name = { new: 'garage_create_order', edit: 'garage_edit_order', intake: 'garage_publish_manager_intake' }[mode];
      args = { ...args, p_order_id: args.p_id, p_intake_id: args.p_id };
      if (mode === 'new') {
        for (const [key, value] of Object.entries(args.p_order)) args['p_' + key] = value;
      }
    } else if (name === 'garage_record_team_omission') {
      name = 'garage_record_omitted_completion';
      args = { ...args, p_mechanic_id: args.p_mechanic_ids[0] };
    }
    let result;
    let publishedIntake;
    if (name === 'garage_publish_manager_intake') {
      if (!owner) return errorResult('Owner access required.', '42501');
      publishedIntake = managerIntakes.find(row => row.id === args.p_intake_id);
      if (!publishedIntake || publishedIntake.version !== args.p_expected_version || publishedIntake.order_id) return errorResult('This request changed. Reopen it.', '40001');
      args = { ...args, ...Object.fromEntries(Object.entries(args.p_order || {}).map(([key, value]) => ['p_' + key, value])), p_source: 'manager' };
    }
    if (name === 'garage_create_order' || name === 'garage_publish_manager_intake') {
      if (!owner) return errorResult('Owner access required.', '42501');
      if (!args.p_vehicle?.trim() || !args.p_tasks?.length) return errorResult('Vehicle and work are required.');
      if (args.p_source === 'owner' && args.p_tasks.some(task => !task.assigned_to)) return errorResult('Assign every task to a mechanic.');
      if (args.p_source === 'manager' && args.p_tasks.some(task => task.assigned_to)) return errorResult('Shared tasks cannot have mandatory assignments.');
      if (args.p_tasks.some(task => task.work_code === 'W19' && ![5, 15].includes(task.options?.tint_percent))) return errorResult('Choose an approved tint percentage.');
      serial += 1;
      const orderId = `aaaaaaaa-aaaa-4aaa-8aaa-${String(serial).padStart(12, '0')}`;
      const order = {
        id: orderId, order_number: `TEST-${String(serial).padStart(4, '0')}`,
        vehicle: args.p_vehicle, vin: args.p_vin || '', colour: args.p_colour || '',
        vehicle_group_code: args.p_vehicle_group_code, vehicle_group_name: 'Test vehicle group',
        source: args.p_source, status: 'published', instructions: args.p_instructions || '',
        planned_date: args.p_planned_date || null, due_date: args.p_due_date || null,
        priority: args.p_priority || 'normal', manager_label: args.p_manager_label || '',
        version: 1, created_at: '2026-11-12T10:00:00Z',
        tasks: args.p_tasks.map((task, index) => ({
          id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(serial * 100 + index).padStart(12, '0')}`,
          work_code: task.work_code, work_name: workName(task.work_code), options: task.options || {},
          status: 'pending', mechanic_ids: task.mechanic_ids, assigned_to: task.assigned_to || null,
          assigned_name: staff.find(row => row.id === task.assigned_to)?.name || null,
          working_mechanic_id: null, working_name: null, blocker_reason: '', version: 1, completed_at: null,
        })),
      };
      orders.unshift(order);
      if (publishedIntake) {
        order.source_id = publishedIntake.source_id; order.source_name = publishedIntake.source_name;
        order.source_row_number = publishedIntake.row_numbers[0];
        publishedIntake.order_id = order.id; publishedIntake.status = 'owner_managed'; publishedIntake.owner_managed = true; publishedIntake.version += 1;
      }
      result = { data: { ...clone(order), order_id: order.id, order_version: order.version }, error: null };
    } else if (name === 'garage_edit_order') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const order = orders.find(row => row.id === args.p_order_id);
      if (!order || order.version !== args.p_expected_version) return errorResult('This order changed. Reopen it.', '40001');
      for (const task of order.tasks.filter(task => ['in_progress', 'blocked', 'completed'].includes(task.status))) {
        const updated = args.p_tasks.find(item => item.id === task.id);
        if (!updated || updated.work_code !== task.work_code || JSON.stringify(updated.options) !== JSON.stringify(task.options)) return errorResult('Recorded work must stay unchanged.');
      }
      Object.assign(order, args.p_order);
      order.tasks = args.p_tasks.map((item, index) => {
        const previous = order.tasks.find(task => task.id === item.id);
        return previous ? { ...previous, ...item } : {
          ...item, id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(900000 + index).padStart(12, '0')}`,
          work_name: workName(item.work_code), status: 'pending', working_mechanic_id: null, working_name: null,
          assigned_name: staff.find(row => row.id === item.assigned_to)?.name || null, version: 1, blocker_reason: '', completed_at: null,
        };
      });
      order.version += 1;
      const intake = managerIntakes.find(row => row.order_id === order.id);
      if (intake) { intake.owner_managed = true; intake.status = 'owner_managed'; intake.version += 1; }
      result = { data: { ...clone(order), order_id: order.id, order_version: order.version }, error: null };
    } else if (name === 'garage_record_omitted_completion') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const order = orders.find(row => row.id === args.p_order_id);
      if (!order || order.version !== args.p_expected_version) return errorResult('This order changed. Reopen it.', '40001');
      if (order.status === 'cancelled' || !args.p_note?.trim() || !args.p_completed_at || !staff.some(row => row.id === args.p_mechanic_id)) return errorResult('Confirm the completed work and the mechanic.');
      if (order.tasks.some(task => task.status !== 'cancelled' && task.work_code === args.p_work_code && JSON.stringify(task.options || {}) === JSON.stringify(args.p_options || {}))) return errorResult('This work is already recorded.');
      serial += 1;
      const taskId = `bbbbbbbb-bbbb-4bbb-8bbb-${String(800000 + serial).padStart(12, '0')}`;
      order.tasks.push({ id: taskId, work_code: args.p_work_code, work_name: workName(args.p_work_code),
        options: args.p_options || {}, instructions: '', status: 'completed', assigned_to: null, assigned_name: null,
        working_mechanic_id: args.p_mechanic_id, working_name: staff.find(row => row.id === args.p_mechanic_id).name,
        completed_at: args.p_completed_at, mechanic_ids: args.p_mechanic_ids, blocker_reason: '', version: 1 });
      order.version += 1;
      result = { data: { order_id: order.id, order_number: order.order_number, order_version: order.version, task_id: taskId }, error: null };
    } else if (name === 'garage_pay_save_amounts') {
      const id = args.p_task_id;
      const source = fixture.financials?.tasks?.find(row => row.task_id === id)?.payout
        || fixture.payWorklist?.find(row => row.task_id === id);
      if (!source) return errorResult('Task unavailable.', '40001');
      const current = {...source, ...payouts.get(id)};
      if (current.version !== args.p_expected_version) return errorResult('Payout changed.', '40001');
      const amounts = args.p_amounts;
      if (!Array.isArray(amounts) || !amounts.length || amounts.some(row => !Number.isSafeInteger(row.kopeks) || row.kopeks < 0)
          || new Set(amounts.map(row => row.mechanic_id)).size !== amounts.length) return errorResult('Invalid amounts.', '22023');
      if (current.candidates.some(person => !person.former && !amounts.some(row => row.mechanic_id === person.mechanic_id))
          || amounts.some(row => !current.candidates.some(person => person.mechanic_id === row.mechanic_id)))
        return errorResult('Payout roster changed.', '40001');
      const shares = amounts.map(row => ({...current.candidates.find(person => person.mechanic_id === row.mechanic_id), ...row}));
      const pool_kopeks = shares.reduce((sum, row) => sum + row.kopeks, 0);
      if (pool_kopeks > 999999999999 || !pool_kopeks && !args.p_zero_confirmed
          || (current.version > 0 || shares.some(person => person.former)) && !args.p_reason?.trim())
        return errorResult('Check amount and reason.', '22023');
      const revision = {version: current.version + 1, pool_kopeks, shares};
      payouts.set(id, revision);
      (payHistory[id] ||= []).unshift({...clone(revision), saved_at: new Date().toISOString(),
        actor_name: fixture.profile?.name || 'Владелец', reason: args.p_reason});
      result = {data: revision.version, error: null};
    } else if (name === 'garage_save_task_pricing') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const old = pricing.get(args.p_task_id);
      if ((old?.version || 0) !== args.p_expected_version) return errorResult('Private price changed.', '40001');
      const version = args.p_expected_version + 1;
      pricing.set(args.p_task_id, { version, override_kopeks: args.p_override_kopeks, private_comment: args.p_private_comment });
      result = { data: version, error: null };
    } else if (name === 'garage_comment_order' || name === 'garage_set_wrapping_stage') {
      const order = orders.find(item => item.id === args.p_order_id);
      if (!order || currentRole() !== 'mechanic' || !visibleOrders().some(item => item.id === order.id))
        return errorResult('Visit unavailable.', '42501');
      if (order.status !== 'published' || workflow(order).state === 'review')
        return errorResult('Order changed.', '40001');
      const instant = new Date().toISOString();
      if (name === 'garage_comment_order') {
        const note = args.p_note.trim();
        if (!note || note.length > 2000) return errorResult('Invalid comment', '22023');
        const comment = { id: crypto.randomUUID(), author: memberName(user.id), note, created_at: instant };
        (order.mechanic_comments ||= []).push(comment);
        result = {data:{...comment,order_id:order.id},error:null};
      } else {
        const stage = args.p_stage;
        const eligible = order.tasks.filter(task => isWrapping(task) && (!args.p_task_id || task.id === args.p_task_id) &&
          (order.source === 'manager' || taskVisible(task)));
        if (!eligible.length || !['prep','heat'].includes(stage)) return errorResult('Work unavailable.', '42501');
        let changed = false;
        for (const task of eligible) {
          const stages = stagesFor(task, order);
          const part = stages[stage];
          if (args.p_checked && part.can_check_work) {
            part.participants.push({mechanic_id:user.id,name:memberName(user.id),status:'confirmed',
              confirmed_at:instant,confirmation_origin:'mechanic'});
          } else if (!args.p_checked && part.can_uncheck_work) {
            part.participants = part.participants.filter(person => person.mechanic_id !== user.id);
          } else continue;
          part.can_check_work = !args.p_checked;
          part.can_uncheck_work = args.p_checked;
          task.stages = stages;
          changed = true;
        }
        if (changed) {
          order.version++;
          inlineCheckedOrders.add(order.id);
        }
        result = {data:{order_id:order.id,stage,checked:args.p_checked,version:order.version},error:null};
      }
    } else if (name === 'garage_check_work') {
      const order = orders.find(item => item.tasks.some(task => task.id === args.p_task_id));
      const task = order?.tasks.find(item => item.id === args.p_task_id);
      if (!task || owner || currentRole() !== 'mechanic' || order.source === 'owner' && !taskVisible(task)) {
        return errorResult('Work unavailable.', '42501');
      }
      const people = members(task);
      const me = people.find(person => person.mechanic_id === user.id);
      if (order.status !== 'published' || workflow(order).state === 'review' || task.status === 'cancelled') {
        return errorResult('Work already submitted.', '40001');
      }
      if (me?.status !== 'confirmed') {
        const instant = new Date().toISOString();
        inlineChecks.set(task.id + ':' + user.id, { member: me && clone(me), status: task.status });
        const worker = me || { mechanic_id: user.id, name: memberName(user.id) };
        Object.assign(worker, {status: 'confirmed', confirmed_at: instant, confirmation_origin: 'mechanic'});
        if (!me) people.push(worker);
        task.participants = people;
        task.status = 'completed';
        task.working_mechanic_id ||= user.id;
        task.completed_at ||= instant;
        task.version++;
        order.version++;
        inlineCheckedOrders.add(order.id);
      }
      result = { data: { order_id: order.id, task_id: task.id, status: task.status, version: task.version }, error: null };
    } else if (name === 'garage_uncheck_work') {
      const order = orders.find(item => item.tasks.some(task => task.id === args.p_task_id));
      const task = order?.tasks.find(item => item.id === args.p_task_id);
      if (!task || !readable(task, order).can_uncheck_work) return errorResult('Work unavailable.', '42501');
      if (task.version !== args.p_expected_version) return errorResult('Work changed.', '40001');
      const key = task.id + ':' + user.id;
      const before = inlineChecks.get(key);
      inlineChecks.delete(key);
      const people = task.participants.filter(p => p.mechanic_id !== user.id);
      if (before.member) people.push(before.member);
      const credited = people.find(p => p.status === 'confirmed');
      task.participants = people;
      if (!credited) {
        task.status = ['in_progress', 'blocked'].includes(before.status) ? before.status : 'pending';
        task.completed_at = null;
      }
      if (task.working_mechanic_id === user.id)
        task.working_mechanic_id = credited?.mechanic_id || (task.status === 'pending' ? null : user.id);
      task.version++;
      order.version++;
      result = { data: { order_id: order.id, task_id: task.id, status: task.status, version: task.version }, error: null };
    } else if (name === 'garage_submit_work') {
      const order = orders.find(item => item.id === args.p_order_id);
      if (!order || !readableWorkflow(order, order.tasks).can_submit) return errorResult('Submission unavailable.', '42501');
      if (order.version !== args.p_expected_version) return errorResult('Order changed.', '40001');
      const current = workflow(order);
      Object.assign(current, { state: 'review', holder_id: user.id, handed_by: user.id, origin: current.origin || 'inline',
        handed_at: new Date().toISOString(), handoff_note: args.p_note || '',
        handoff_tasks: order.tasks.map(({id, work_name, status, participants}) => ({id, work_name, status, participants})) });
      order.version++;
      recordTransition(order, 'handoff');
      result = { data: { order_id: order.id, state: 'review', version: order.version }, error: null };
    } else if (name === 'garage_vehicle_action' || name === 'garage_close_review') {
      const order = orders.find(item => item.id === args.p_order_id);
      if (!order || (order.source === 'owner' && !owner && workflow(order).holder_id !== user.id &&
          !order.tasks.some(taskVisible))) return errorResult('Vehicle unavailable.', '42501');
      if (name === 'garage_close_review' && !owner) return errorResult('Owner access required.', '42501');
      if (order.version !== args.p_expected_version) return { ...errorResult('Vehicle version changed.', '40001'), status: 500 };
      const action = name === 'garage_close_review' ? 'close' : args.p_action;
      if (name === 'garage_close_review') {
        const snapshot = reviewSnapshot(order);
        if (snapshot.token !== args.p_expected_token) return { ...errorResult('Review snapshot changed.', '40001'), status: 500 };
        if (snapshot.requires_acknowledgement && !args.p_acknowledge_missing)
          return errorResult('Acknowledge missing amounts.', '22023');
      }
      const current = workflow(order);
      const allowed = readableWorkflow(order, order.tasks);
      if (!allowed['can_' + action]) return errorResult('Vehicle action unavailable.', '42501');
      if (action === 'take') {
        current.state = 'active'; current.origin = 'explicit'; current.holder_id = user.id; current.taken_at = new Date().toISOString();
      } else if (action === 'handoff') {
        current.state = 'review'; current.handed_at = new Date().toISOString();
        current.handoff_note = args.p_note || '';
        current.handoff_tasks = order.tasks.map(({id, work_name, status}) => ({id, work_name, status}));
      } else if (action === 'return') {
        current.state = current.origin === 'inline' ? 'available' : 'active';
        if (current.origin === 'inline') current.holder_id = null;
        current.returned_at = new Date().toISOString();
        current.return_note = args.p_note || '';
      } else if (action === 'close') {
        current.state = 'closed';
        order.status = 'closed';
        order.closed_at = new Date().toISOString();
      }
      order.version += 1;
      recordTransition(order, action);
      result = { data: { order_id: order.id, version: order.version, state: current.state }, error: null };
    } else if (name === 'garage_team_action') {
      const order = orders.find(row => row.tasks.some(task => task.id === args.p_task_id));
      const task = order?.tasks.find(row => row.id === args.p_task_id);
      if (!task || task.version !== args.p_expected_version) return errorResult('Task version changed.', '40001');
      if (!owner && workflow(order).state !== 'active') return errorResult('Take or reopen the vehicle first.', '42501');
      const participants = members(task);
      const me = participants.find(p => p.mechanic_id === user.id);
      const target = participants.find(p => p.mechanic_id === args.p_mechanic_id);
      const action = args.p_action;
      const person = id => ({ mechanic_id: id, name: memberName(id), status: 'assigned', confirmed_at: null });
      if (action === 'join' && order.source === 'manager' && !me && !participants.some(p => p.status === 'confirmed')) {
        participants.push({ ...person(user.id), status: 'working' });
      } else if (action === 'start' && me?.status === 'assigned') me.status = 'working';
      else if (action === 'block' && me?.status === 'working' && args.p_note?.trim()) me.status = 'blocked';
      else if (action === 'resume' && me?.status === 'blocked') me.status = 'working';
      else if (action === 'confirm' && me?.status === 'working') {
        me.status = 'confirmed'; me.confirmed_at = new Date().toISOString();
      } else if (action === 'leave' && me && order.source === 'manager' && !participants.some(p => p.status === 'confirmed')) {
        participants.splice(participants.indexOf(me), 1);
      } else if (owner && action === 'assign' && !target) participants.push(person(args.p_mechanic_id));
      else if (owner && ['replace', 'remove'].includes(action) && target && args.p_note?.trim()) {
        participants.splice(participants.indexOf(target), 1);
        if (action === 'replace') participants.push(person(args.p_replacement_id));
      } else if (!(action === 'note' && me && args.p_note?.trim())) return errorResult('Action unavailable.', '42501');
      if (args.p_note) {
        task.notes ||= [];
        task.notes.push({ id: crypto.randomUUID(), mechanic_id: user.id, name: memberName(user.id),
          note: args.p_note, created_at: new Date().toISOString(), action });
      }
      task.participants = participants;
      task.status = !participants.length || participants.every(p => p.status === 'assigned') ? 'pending'
        : participants.every(p => p.status === 'confirmed') ? 'completed'
        : participants.every(p => p.status === 'blocked') ? 'blocked' : 'in_progress';
      task.blocker_reason = action === 'block' ? args.p_note : '';
      if (task.status === 'completed') task.completed_at = new Date().toISOString();
      task.version += 1; order.version += 1;
      result = { data: { task_id: task.id, status: task.status, version: task.version }, error: null };
    } else if (name === 'garage_task_action') {
      const order = orders.find(row => row.tasks.some(task => task.id === args.p_task_id));
      const task = order?.tasks.find(row => row.id === args.p_task_id);
      if (!order || !task) return errorResult('Task not found.', '42501');
      if (task.version !== args.p_expected_version) return errorResult('This task changed. Refresh and try again.');
      if (order.status !== 'published') return errorResult('This order is no longer active.');
      const action = args.p_action;
      if (['reassign', 'cancel'].includes(action) && !owner) return errorResult('Owner access required.', '42501');
      if (action === 'start') {
        if (task.status !== 'pending') return errorResult('This task is already taken.');
        if (order.source === 'owner' && task.assigned_to !== user.id) return errorResult('This task belongs to another mechanic.', '42501');
        task.status = 'in_progress'; task.working_mechanic_id = user.id; task.working_name = fixture.profile?.name || 'Test Mechanic';
      } else if (['block', 'resume', 'complete', 'release'].includes(action)) {
        if (task.working_mechanic_id !== user.id) return errorResult('This task belongs to another mechanic.', '42501');
        if (action === 'release' && order.source !== 'manager') return errorResult('Owner assignments cannot return to the queue.');
        if (action === 'block' && !args.p_note?.trim()) return errorResult('A reason is required.');
        task.status = { block: 'blocked', resume: 'in_progress', complete: 'completed', release: 'pending' }[action];
        task.blocker_reason = action === 'block' ? args.p_note : '';
        if (action === 'complete') task.completed_at = '2026-11-12T11:00:00Z';
        if (action === 'release') { task.working_mechanic_id = null; task.working_name = null; }
      } else if (action === 'reassign') {
        if (!args.p_note?.trim() || !args.p_assignee) return errorResult('A mechanic and reason are required.');
        task.assigned_to = args.p_assignee;
        task.assigned_name = staff.find(row => row.id === args.p_assignee)?.name || null;
        if (task.working_mechanic_id) { task.working_mechanic_id = args.p_assignee; task.working_name = task.assigned_name; }
      } else if (action === 'cancel') {
        if (!args.p_note?.trim()) return errorResult('A reason is required.');
        task.status = 'cancelled';
      } else return errorResult('Unknown action.');
      task.version += 1;
      result = { data: clone(task), error: null };
    } else if (name === 'garage_order_action') {
      if (!owner) return errorResult('Owner access required.', '42501');
      const order = orders.find(row => row.id === args.p_order_id);
      if (!order) return errorResult('Order not found.');
      if (order.version !== args.p_expected_version) return errorResult('This order changed. Refresh and try again.');
      if (args.p_action === 'close' && order.tasks.some(task => !['completed', 'cancelled'].includes(task.status))) return errorResult('Complete or cancel outstanding tasks first.');
      if (args.p_action === 'cancel' && !args.p_note?.trim()) return errorResult('A reason is required.');
      order.status = args.p_action === 'close' ? 'closed' : 'cancelled';
      if (args.p_action === 'cancel') {
        for (const task of order.tasks) {
          if (!['completed', 'cancelled'].includes(task.status)) { task.status = 'cancelled'; task.version += 1; }
        }
      }
      order.version += 1;
      result = { data: { ...clone(order), order_id: order.id, order_version: order.version }, error: null };
    } else return errorResult(`Unexpected test RPC: ${name}`);
    if (request) receipts.set(request, { fingerprint, result: clone(result) });
    if ((fixture.loseInlineResponseOnce || []).includes(name) && !lostInlineResponses.has(name)) {
      lostInlineResponses.add(name);
      return errorResult('Network response was lost. Retry the same request.', 'NETWORK');
    }
    if (name === 'garage_create_order' && fixture.loseCreateResponseOnce && !lostCreateResponse) {
      lostCreateResponse = true;
      return errorResult('Network response was lost. Retry the same request.', 'NETWORK');
    }
    if (name === 'garage_record_omitted_completion' && fixture.loseCompletionResponseOnce && !lostCompletionResponse) {
      lostCompletionResponse = true;
      return errorResult('Network response was lost. Retry the same request.', 'NETWORK');
    }
    return result;
  }

  return {
    supabaseUrl: fixture.supabaseUrl || 'https://example.supabase.co',
    channel(name) {
      const channel = {
        name, subscriptions: [],
        on(type, options, callback) {
          this.subscriptions.push({ type, options, callback });
          calls.push({ method: 'channel.on', name, type, options: clone(options) });
          return this;
        },
        subscribe(status) {
          if (!fixture.realtimeUnavailable) channels.add(this);
          // Real-PG acceptance bridges committed recipient revisions between isolated Chromium contexts.
          if (globalThis.__garageReadFixtureRevision) {
            let last = fixture.initialBoardRevision;
            let reading = false;
            this.timer = setInterval(async () => {
              if (reading) return;
              reading = true;
              try {
                const revision = await globalThis.__garageReadFixtureRevision();
                if (revision > last && channels.has(this)) {
                  last = revision;
                  globalThis.__garageBoardSignal({recipient_id: user.id, revision});
                }
              } finally {
                reading = false;
              }
            }, 75);
          }
          queueMicrotask(() => status?.(fixture.realtimeUnavailable ? 'CHANNEL_ERROR' : 'SUBSCRIBED'));
          return this;
        },
      };
      return channel;
    },
    async removeChannel(channel) {
      clearInterval(channel.timer);
      channels.delete(channel);
      calls.push({ method: 'removeChannel', name: channel.name });
      return 'ok';
    },
    functions: { invoke },
    auth: {
      async setSession(tokens) {
        calls.push({ method: 'setSession' });
        if (tokens.access_token !== fixtureSession.access_token || tokens.refresh_token !== fixtureSession.refresh_token) {
          return errorResult('Invalid fixture session.', 'invalid_credentials');
        }
        emit('SIGNED_IN', { user });
        return { data: { user, session }, error: null };
      },
      async getSession() {
        calls.push({ method: 'getSession' });
        await pause(fixture.sessionDelay);
        return { data: { session }, error: null };
      },
      async getUser() {
        calls.push({ method: 'getUser' });
        await pause(fixture.userDelay);
        return {
          data: { user: session?.user || null },
          error: fixture.userError ? { message: fixture.userError } : null,
        };
      },
      onAuthStateChange(callback) {
        listeners.add(callback);
        queueMicrotask(() => {
          if (listeners.has(callback)) callback('INITIAL_SESSION', session);
        });
        return { data: { subscription: { unsubscribe: () => listeners.delete(callback) } } };
      },
      async signInWithPassword() {
        // Do not record credentials, even the fake credentials used by tests.
        calls.push({ method: 'signInWithPassword' });
        await pause(fixture.loginDelay);
        if (fixture.notificationDuringLogin) emit(fixture.notificationDuringLogin, { user });
        if (fixture.loginError) {
          return { data: { user: null, session: null }, error: { message: fixture.loginError } };
        }
        session = { user };
        queueMicrotask(() => emit('SIGNED_IN', session));
        return { data: { user, session }, error: null };
      },
      async resetPasswordForEmail(email, { redirectTo }) {
        calls.push({ method: 'resetPasswordForEmail', redirectTo });
        return { data: {}, error: null };
      },
      async signOut() {
        calls.push({ method: 'signOut' });
        await pause(fixture.signOutDelay);
        if (fixture.signOutError) return { error: { message: fixture.signOutError } };
        emit('SIGNED_OUT', null);
        return { error: null };
      },
      async updateUser({ email, password }, options = {}) {
        calls.push({ method: 'updateUser', email, redirect: options.emailRedirectTo, suppliedPassword: Boolean(password) });
        if (!fixture.updateError && email) {
          if (fixture.confirmEmailImmediately) user.email = email;
          else user.new_email = email;
        }
        return { data: { user }, error: fixture.updateError ? { message: fixture.updateError } : null };
      },
    },
    rpc,
    from(table) {
      calls.push({ method: 'from', table });
      if (table !== 'profiles') throw new Error(`Unexpected skeleton database read: ${table}`);
      const query = {
        select() { return query; },
        eq() { return query; },
        single: profile,
        maybeSingle: profile,
      };
      return query;
    },
  };
}
