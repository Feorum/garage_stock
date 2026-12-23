import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useSyncExternalStore } from 'preact/compat';
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Clock3,
  Ellipsis,
  History,
  Layers,
  List,
  Plus,
  Receipt,
  RefreshCw,
  Search,
} from 'lucide-preact';
import { IconButton, Modal, PanelActions } from './interface';
import { useOwnerData } from './owner-data';
import { workshopDay, type Client } from './workspace-types';
import { journalError } from './owner-journal-data';
import { journalKey } from './owner-journal-reader';
import { accessDenied } from './workspace-resource';
import {
  actionLabels,
  amount,
  journalKinds,
  monthLabel,
  monthShift,
  net,
  signed,
  subtotal,
  type Filter,
  type Journal,
  type Totals,
} from './owner-journal-model';
import { Empty, LinkRow, Movement, WorkerList, type Controls, type Panel } from './owner-journal-ui';
import { JournalDetails, panelLabel } from './owner-journal-details';
import { JournalEditor } from './owner-journal-editor';
import { SubmissionNotice } from './owner-journal-confirm';
import { JournalExport } from './owner-journal-export';
import './owner-journal.css';

type Frame = { panel: Panel; opener: HTMLElement | null; scroll: number };
function panelFromQuery(query: string): Panel | undefined {
  const params = new URLSearchParams(query);
  const tab = params.get('panel');
  if (tab === 'acts' || tab === 'results') return { kind: tab };
  const key = params.get('visit') || '';
  if (!/^(custom-)?[a-z0-9_-]{1,100}$/i.test(key)) return;
  return { kind: 'visit', visit: { order_id: key.replace(/^custom-/, ''), custom: key.startsWith('custom-') } };
}

function TotalsBar({ totals, show }: { totals: Totals; show(kind: Filter): void }) {
  const data = [
    { icon: ArrowDownLeft, tone: 'green', name: 'Поступило', value: amount(totals.received), kind: 'in' },
    { icon: ArrowUpRight, tone: '', name: 'Выплаты и расходы', value: amount(totals.spent), kind: 'out' },
    { icon: ArrowLeftRight, tone: 'blue', name: 'Изменение денег', value: signed(net(totals)), kind: 'all' },
  ] as const;
  return (
    <section class="jr-totals" aria-label="Движение денег за месяц">
      {data.map(({ name, value, tone, kind, icon: Icon }) => (
        <button type="button" key={kind} onClick={() => show(kind)}>
          <span class={'jr-symbol ' + tone}>
            <Icon size={20} aria-hidden="true" />
          </span>
          <span>
            {name}
            <b>
              {value} <small>BYN</small>
            </b>
          </span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      ))}
    </section>
  );
}
function More({ label, run }: { label: string; run(): void }) {
  return (
    <button type="button" class="jr-action" onClick={run}>
      {label}
      <ArrowUpRight size={15} aria-hidden="true" />
    </button>
  );
}
function Summary({ data, open }: { data: Journal; open: Controls['open'] }) {
  const unpaid = subtotal(data.acts.filter(a => a.status === 'unpaid').map(a => a.amount_kopeks));
  const unknown = data.acts.filter(a => a.status === 'unknown').length;
  const film = subtotal(data.results.map(r => r.consumables_kopeks));
  const tax = subtotal(data.expenses.filter(e => e.category === 'tax' && !e.voided_at).map(e => e.amount_kopeks));
  const label = (total: ReturnType<typeof subtotal>) =>
    !total.count
      ? 'Нет записей'
      : total.missing
        ? total.known
          ? amount(total.value) + ' · неполно'
          : 'Уточнить'
        : amount(total.value);
  return (
    <aside class="jr-side" aria-label="Сводки за месяц, BYN">
      <section class="jr-box">
        <header>
          <h2>Механики</h2>
          <More label="Все" run={() => open({ kind: 'workers' })} />
        </header>
        <WorkerList staff={data.staff} open={open} />
      </section>
      <section class="jr-box">
        <header>
          <h2>Акты</h2>
          <More label="Все акты" run={() => open({ kind: 'acts' })} />
        </header>
        <LinkRow icon={Clock3} value={label(unpaid)} action={() => open({ kind: 'acts', status: 'unpaid' })}>
          Не оплачены · {unpaid.count}
        </LinkRow>
        {!!unpaid.missing && <p class="jr-note">Без известной суммы · {unpaid.missing}</p>}
        <LinkRow icon={CircleDashed} value={unknown} action={() => open({ kind: 'acts', status: 'unknown' })}>
          Без отметки
        </LinkRow>
      </section>
      <section class="jr-box">
        <header>
          <h2>Затраты за месяц</h2>
        </header>
        <LinkRow icon={Layers} value={label(film)} action={() => open({ kind: 'stock' })}>
          Плёнка и расходники
        </LinkRow>
        <LinkRow icon={Receipt} value={label(tax)} action={() => open({ kind: 'expenses', category: 'tax' })}>
          Налог начислен
        </LinkRow>
        <LinkRow icon={List} action={() => open({ kind: 'expenses' })}>
          Все затраты
        </LinkRow>
      </section>
      <button type="button" class="button jr-to-results" onClick={() => open({ kind: 'results' })}>
        Результат по заказам
        <ArrowUpRight size={16} aria-hidden="true" />
      </button>
    </aside>
  );
}

export function OwnerJournal({ client, online, query }: { client: Client; online: boolean; query: string }) {
  const { journalSubmission: command, journal } = useOwnerData();
  const journalView = journal.view;
  const { data, key, loading: reading, failure, revision } = useSyncExternalStore(journal.subscribe, journal.get);
  const denied = accessDenied(failure);
  const error = failure ? journalError(failure) : '';
  const submission = useSyncExternalStore(command.subscribe, command.get);
  const [month, setMonth] = useState(journalView.month || workshopDay().slice(0, 7));
  const [search, setSearch] = useState(journalView.search || '');
  const [filter, setFilter] = useState<Filter>(journalView.filter || 'all');
  const [voided, setVoided] = useState(journalView.voided || false);
  const [notice, setNotice] = useState('');
  const [frames, setFrames] = useState<Frame[]>([]);
  const [limit, setLimit] = useState(journalView.limit || 1);
  const dialog = useRef<HTMLDialogElement>(null);
  const grid = useRef<HTMLElement>(null);
  const scope = data?.month === month + '-01' ? data : null;
  const top = scope ? frames.at(-1)?.panel : undefined;
  const refresh = useCallback(() => { void journal.read(true).catch(() => {}); }, [journal]);
  const previous = monthShift(month, -1),
    next = monthShift(month, 1);
  useLayoutEffect(() => {
    // Same-session navigation only. Never put customer queries or money in the URL or browser storage.
    Object.assign(journalView, { month, search, filter, voided, limit });
  }, [journalView, month, search, filter, voided, limit]);

  useLayoutEffect(() => {
    if (denied) {
      // The private selection was discarded. A retry should still load
      // the month that is displayed in the period control.
      journalView.month = month;
      setFrames([]);
      setSearch('');
      setFilter('all');
      setVoided(false);
      setLimit(1);
    } else if ((failure as { code?: string })?.code === '40001' && limit > 1) {
      setNotice('Данные обновились. Показаны первые 50 операций.');
      setLimit(1);
    }
  }, [failure]);
  useEffect(() => {
    if (denied) return;
    const timer = window.setTimeout(() => {
      void journal.read().catch(() => {});
    }, search && limit === 1 ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [journal, month, filter, voided, search, limit, denied]);

  function more() {
    const offset = data?.rows.length ?? 0;
    journalView.limit = limit + 1;
    setLimit(limit + 1);
    void journal.read().then(() => requestAnimationFrame(() => {
      const first = grid.current?.querySelectorAll<HTMLButtonElement>('[data-journal-key]')[offset];
      first?.focus({ preventScroll: true });
    }), () => {});
  }

  function open(panel: Panel) {
    setNotice('');
    const current = dialog.current;
    const frame = {
      panel,
      opener: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scroll: current?.scrollTop || 0,
    };
    setFrames(prior => [...prior, frame]);
  }
  useEffect(() => {
    const panel = panelFromQuery(query);
    if (panel) setFrames([{ panel, opener: null, scroll: 0 }]);
  }, [query]);
  function close() {
    setFrames([]);
    if (panelFromQuery(location.hash.split('?')[1] || '')) {
      history.replaceState(history.state, '', '#reports');
      window.dispatchEvent(new Event('hashchange'));
    }
  }
  function back() {
    const frame = frames.at(-1);
    if (frames.length < 2) {
      close();
      return;
    }
    setFrames(prior => prior.slice(0, -1));
    requestAnimationFrame(() => {
      if (dialog.current) dialog.current.scrollTop = frame?.scroll || 0;
      if (frame?.opener?.isConnected) frame.opener.focus({ preventScroll: true });
    });
  }
  useLayoutEffect(() => {
    if (!dialog.current) return;
    dialog.current.scrollTop = 0;
    dialog.current.querySelector<HTMLElement>('[data-panel-start]')?.focus({ preventScroll: true });
  }, [top]);
  const handleSaved = useRef<string>();
  useEffect(() => {
    if (submission?.status !== 'saved' || handleSaved.current === submission.input.p_request_id) return;
    handleSaved.current = submission.input.p_request_id;
    setNotice(actionLabels[submission.input.p_action] + ' · Сохранено');
    setFrames(stack => {
      if (stack.at(-1)?.panel.kind !== 'edit') return stack;
      const next = stack.slice(0, -1);
      const current = next.at(-1);
      if (
        current?.panel.kind === 'movement' &&
        submission.id &&
        ['cash_replace', 'bank_replace'].includes(submission.input.p_action)
      ) {
        const row = { ...current.panel.row, id: submission.id };
        next[next.length - 1] = { ...current, panel: { kind: 'movement', row } };
      }
      if (current?.panel.kind === 'create') return [];
      return next;
    });
    command.clear();
  }, [submission, command]);
  // Monthly totals remain valid while a search is debounced. Its rows,
  // filtered totals, cursor and export must match the current controls.
  const selected = key === journalKey(month, search, filter, voided) ? scope : null;
  const loading = reading || (!!scope && !selected);
  const ctrl: Controls = {
    client,
    month,
    report: scope,
    online,
    open,
    edit: editor => open({ kind: 'edit', editor }),
    back,
    close,
    refresh,
  };
  function show(kind: Filter) {
    setSearch('');
    setFilter(kind);
    setVoided(false);
    setLimit(1);
    grid.current?.focus({ preventScroll: true });
    grid.current?.scrollIntoView({ block: 'nearest' });
  }
  const filtered = filter !== 'all' || search.trim() !== '' || voided;
  function changeMonth(value: string) {
    if (!/^\d{4}-\d\d$/.test(value) || value.startsWith('0000')) return;
    setNotice('');
    setMonth(value);
    setLimit(1);
  }
  return (
    <section
      class="owner-journal"
      aria-label="Финансовый журнал"
      onClickCapture={event => {
        const button = event.target instanceof Element ? event.target.closest('button') : null;
        if (button && document.activeElement !== button) button.focus({ preventScroll: true });
      }}
    >
      <div class="owner-board-heading">
        <h1 data-route-heading tabIndex={-1}>
          Отчёты
        </h1>
        <div class="jr-controls">
          <div class="jr-month">
            <IconButton
              label="Предыдущий месяц"
              icon={ChevronLeft}
              disabled={!previous}
              onClick={() => changeMonth(previous)}
            />
            <label>
              <span>{monthLabel(month)}</span>
              <input
                type="month"
                aria-label="Период журнала"
                min="0001-01"
                max="9999-12"
                value={month}
                onChange={event => changeMonth(event.currentTarget.value)}
              />
            </label>
            <IconButton
              label="Следующий месяц"
              icon={ChevronRight}
              disabled={!next}
              onClick={() => changeMonth(next)}
            />
          </div>
          <button
            type="button"
            disabled={!online || !scope || submission?.status === 'sending' || submission?.status === 'unknown'}
            class="button button-primary"
            onClick={() => open({ kind: 'create' })}
          >
            <Plus size={17} aria-hidden="true" />
            Новая операция
          </button>
          <IconButton label="Ещё · Инструменты отчётов" icon={Ellipsis} onClick={() => open({ kind: 'more' })} />
        </div>
      </div>
      {error && (
        <p class="jr-error" role="alert">
          {error}{' '}
          <button type="button" class="button" onClick={refresh}>
            Повторить
          </button>
        </p>
      )}
      {!online && (
        <p class="notice" role="status">
          Нет сети. Для проведения операций восстановите подключение.
        </p>
      )}
      {notice && (
        <p class="jr-notice" role="status">
          {notice}{' '}
          <button type="button" class="jr-action" onClick={() => open({ kind: 'history' })}>
            История правок
          </button>
        </p>
      )}
      {scope && top?.kind !== 'edit' && <SubmissionNotice />}
      {loading && !scope && (
        <p role="status" class="jr-empty">
          Загружаем отчёт…
        </p>
      )}
      {scope && (
        <>
          <TotalsBar totals={scope.totals} show={show} />
          <div class="jr-layout">
            <section class="jr-log" ref={grid} tabIndex={-1} aria-label="Операции" aria-busy={loading}>
              <div class="jr-tools">
                <header>
                  <h2>
                    Операции {selected && <span class="jr-count">{selected.selection.count}</span>}
                  </h2>
                  <button type="button" class="jr-action" onClick={() => open({ kind: 'history' })}>
                    <History size={16} aria-hidden="true" />
                    История правок
                  </button>
                </header>
                <div class="jr-filter">
                  <label>
                    <Search size={16} aria-hidden="true" />
                    <input
                      type="search"
                      maxLength={120}
                      placeholder="Механик, акт, авто, статья"
                      aria-label="Поиск операций"
                      value={search}
                      onInput={e => {
                        setSearch(e.currentTarget.value);
                        setLimit(1);
                      }}
                    />
                  </label>
                  <select
                    aria-label="Вид операции"
                    value={filter}
                    onChange={e => {
                      setFilter(e.currentTarget.value as Filter);
                      setLimit(1);
                    }}
                  >
                    <option value="all">Все операции</option>
                    <option value="in">Поступления</option>
                    <option value="out">Списания</option>
                    {Object.entries(journalKinds).map(([v, name]) => (
                      <option key={v} value={v}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <IconButton label="Обновить журнал" icon={RefreshCw} disabled={loading} onClick={refresh} />
                </div>
                {filtered && (
                  <div class="jr-selection">
                    {selected && <span>По выборке · {signed(net(selected.selection), true)}</span>}
                    <button type="button" class="jr-action" onClick={() => show('all')}>
                      Сбросить
                    </button>
                  </div>
                )}
              </div>
              <div class="jr-tx jr-label" aria-hidden="true">
                <span>Дата</span>
                <span>Операция и основание</span>
                <span class="jr-method">Способ</span>
                <span>Сумма, BYN</span>
              </div>
              {selected?.rows.map(row => (
                <Movement key={row.event_key} row={row} open={open} />
              ))}
              {selected && !selected.rows.length && !loading && (
                <Empty>{filtered ? 'По этим условиям операций нет.' : 'За этот месяц операций пока нет.'}</Empty>
              )}
              {loading && (
                <p role="status" class="jr-note">
                  Обновляем журнал…
                </p>
              )}
              <div class="jr-log-end">
                <label>
                  <input
                    type="checkbox"
                    checked={voided}
                    onChange={e => {
                      setVoided(e.currentTarget.checked);
                      setLimit(1);
                    }}
                  />
                  Показывать отменённые
                </label>
                <JournalExport
                  client={client}
                  month={month}
                  filter={filter}
                  search={search}
                  voided={voided}
                  report={scope}
                  disabled={!online || loading}
                />
                {selected?.next && (
                  <button
                    type="button"
                    class="button button-small"
                    disabled={loading}
                    onClick={more}
                  >
                    Показать ещё
                  </button>
                )}
              </div>
            </section>
            <Summary data={scope} open={open} />
          </div>
        </>
      )}
      {top && (
        <Modal title={panelLabel(top)} className="jr-drawer" dialogRef={dialog} dismiss={close}>
          <div class="jr-cap">
            <h2 data-panel-start tabIndex={-1}>
              {panelLabel(top)}
            </h2>
            <PanelActions
              back={frames.length > 1 ? { label: 'Назад', run: back } : undefined}
              close={close}
              closeLabel="Закрыть сведения"
            />
          </div>
          {frames.map(({ panel }, depth) => (
            <div class="jr-content" key={depth} hidden={depth !== frames.length - 1}>
              {notice && panel === top && top.kind !== 'edit' && (
                <p role="status" class="jr-notice">
                  {notice}
                </p>
              )}
              {panel.kind === 'edit' ? (
                <JournalEditor {...ctrl} editor={panel.editor} />
              ) : (
                <JournalDetails {...ctrl} revision={revision} panel={panel} />
              )}
            </div>
          ))}
        </Modal>
      )}
    </section>
  );
}
