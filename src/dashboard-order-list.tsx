import type { ComponentChildren } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { dashboardCatalogueTotal, dashboardMetricOrders, dashboardWorkRows, lastDayOfWeek, matchesOrder as matchesWorkOrder, ordersInWeek, parseDashboardScope,
  shiftDate, type DashboardMetric, type DashboardOrder, type DashboardScope } from './dashboard-model';
import { isVisibleOrderView, maskedVin, nextTableSort, orderColumns, orderTableCsv, orderTableDefaults, orderViewHref, readOrderTableSettings,
  sortTableRows, withOrderColumns, workColumnIds, workColumns, workTableCsv, type OrderColumn,
  type OrderLayout, type OrderTableSettings, type OrderView, type OrderWorkRow, type TableLayout, type TableSort,
  type WorkColumn } from './dashboard-order-table';
import { alfortOrderColumns, matchesAlfortOrder, type AlfortColumn, type AlfortJournalOrder } from './alfort-order-journal';
import type { AlfortMirrorRow } from './owner-alfort-mirror';
import { OrderViewControls } from './dashboard-order-views';
import { formatOrderDay, weekdayClass } from './order-calendar';
import { useOwnerPreference } from './owner-preferences';
import { money } from './pay-model';
import { dayLabel } from './shift-model';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, Circle, CircleCheck } from 'lucide-preact';
import { Progress } from './interface';
import { VisitColour, VisitPeople, VisitPlace, VisitStatus } from './dashboard-visit';
import { inWorkshop, workSummary } from './workshop-model';
import './dashboard-order-list.css';

const icons = {
  search: 'M16 16l4.5 4.5 M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  download: 'M12 3v12 M7.5 10.5L12 15l4.5-4.5 M4 16v4h16v-4',
  chevron: 'm6 9 6 6 6-6',
  sort: 'M12 4v16 M7 15l5 5 5-5',
  open: 'm9 5 7 7-7 7',
  plus: 'M12 5v14 M5 12h14',
  calendar: 'M4 6h16v15H4z M4 11h16 M8 3v6 M16 3v6',
  list: 'M5 5h14v15H5z M9 9h6 M9 13h6 M9 17h4',
};
function ListIcon({ name }: { name: keyof typeof icons }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>;
}

const dayFormat = new Intl.DateTimeFormat('ru-RU', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const shortDay = (date: string) => dayFormat.format(new Date(date + 'T12:00:00Z'));
const noDate = 'undated';
const metricLabels: Record<DashboardMetric, string> = {
  orders: 'Заказы', visits: 'Визиты', active: 'В работе', closed: 'Закрытые заказы', works: 'Работы',
  completedWorks: 'Выполненные работы', amount: 'По прайсу',
};

function downloadCsv(lines: string[][], period: string, name: string) {
  function quote(value: string) {
    const plainText = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + plainText.replaceAll('"', '""') + '"';
  }
  const text = lines.map(row => row.map(quote).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'garage-' + name + (period ? '-' + period : '') + '.csv';
  document.body.append(link);
  try { link.click(); }
  finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60_000); }
}

type StatusFilter = 'all' | 'workshop' | 'working' | 'returned' | 'active' | 'planned' | 'review' | 'completed' | 'closed' | 'cancelled';
const filters: Record<StatusFilter, string> = {
  all: 'Все статусы', workshop: 'В мастерской', working: 'В работе', returned: 'Возврат', active: 'Активные', planned: 'Запланированные',
  review: 'На проверке', completed: 'Выполненные', closed: 'Закрытые', cancelled: 'Отменённые',
};
function matchesStatus(order: DashboardOrder, status: StatusFilter) {
  switch (status) {
    case 'workshop': return inWorkshop(order);
    case 'working': return inWorkshop(order) && !order.returned;
    case 'returned': return Boolean(order.returned);
    case 'active': return !order.archived && order.status !== 'removed';
    case 'planned': return (order.tone === 'pending' || order.isCustom && order.status === 'open') && !order.returned && !order.inReview;
    case 'review': return order.inReview;
    case 'completed': return order.tone === 'completed';
    case 'closed': return order.status === 'closed';
    case 'cancelled': return order.status === 'cancelled';
    default: return true;
  }
}

interface ColumnHeading { label: string; minWidth: number; weight: number }
interface ColumnDefinition<Row> extends ColumnHeading {
  value: (row: Row) => string | number | null;
  sortValue?: (row: Row) => string | number | null;
}
interface SortControls<Column extends string> {
  keys: Column[];
  columns: Record<Column, ColumnHeading>;
  sort: TableSort<Column> | null;
  onSort: (sort: TableSort<Column>) => void;
  onSheetOrder?: () => void;
  ready: boolean;
}

function TableHeading<Column extends string>({ keys, columns, sort, onSort, ready }: SortControls<Column>) {
  return <div class="od-grid od-columns" role="group" aria-label="Сортировка по столбцам">
    {keys.map(column => {
      const active = sort?.column === column;
      const next = nextTableSort(sort, column);
      return <button key={column} type="button" aria-pressed={active} disabled={!ready}
        aria-description={active ? sort.direction === 'asc' ? 'По возрастанию' : 'По убыванию' : undefined}
        title={next.direction === 'asc' ? 'По возрастанию' : 'По убыванию'}
        class={'od-sort' + (column === 'amount' ? ' is-number' : '') + (active ? ' od-sort-active' : '') + (active && sort.direction === 'desc' ? ' od-desc' : '')}
        onClick={() => onSort(next)}>
        {columns[column].label}<ListIcon name="sort" />
      </button>;
    })}
    <span />
  </div>;
}

function CompactSort<Column extends string>({ keys, columns, sort, onSort, onSheetOrder, ready }: SortControls<Column>) {
  const Icon = sort?.direction === 'desc' ? ArrowDownWideNarrow : ArrowUpNarrowWide;
  const label = sort ? columns[sort.column].label : 'Порядок таблицы';
  return <label class="od-compact-sort" title={'Сортировка · ' + label}>
    <Icon size={17} aria-hidden="true" />
    <span aria-hidden="true">{label}</span>
    <select value={sort ? sort.column + ':' + sort.direction : ''} aria-label="Столбец сортировки" disabled={!ready}
      onChange={event => {
        const [column, direction] = event.currentTarget.value.split(':');
        if (column) onSort({ column: column as Column, direction: direction === 'desc' ? 'desc' : 'asc' });
        else onSheetOrder?.();
      }}>
      {onSheetOrder && <option value="">Порядок таблицы</option>}
      {keys.map(column => <optgroup key={column} label={columns[column].label}>
        <option value={column + ':asc'}>{columns[column].label} · по возрастанию</option>
        <option value={column + ':desc'}>{columns[column].label} · по убыванию</option>
      </optgroup>)}
    </select>
  </label>;
}

function TableCell({ name, label, children, inline }: {
  name: string; label: string; children: ComponentChildren; inline?: boolean;
}) {
  const Cell = inline ? 'span' : 'div';
  return <Cell class={'od-cell od-cell-' + name}>
    <small class="od-cell-label">{label}</small>
    <Cell class="od-cell-value">{children}</Cell>
  </Cell>;
}

function OrderDate({ order }: { order: DashboardOrder }) {
  if (!order.date) return 'Дата не назначена';
  return <time dateTime={order.date} title={formatOrderDay(order.date)}>
    {order.dateKind === 'due' ? 'Срок · ' : ''}{order.date.split('-').reverse().join('.')}
  </time>;
}

function CompactedVehicle({ order, hideVin, hideColour }: { order: DashboardOrder; hideVin?: boolean; hideColour?: boolean }) {
  const vin = !hideVin && maskedVin(order.vin);
  return <span class="od-vehicle">
    <span class="od-vehicle-name"><strong>{order.vehicle}</strong>
      {order.isCustom && <small>Кастомный</small>}
      {vin && <small>{vin}</small>}
    </span>
    {!hideColour && <VisitColour colour={order.colour} />}
  </span>;
}

function SheetCompletion({ order }: { order: DashboardOrder }) {
  const value = order.sheetCompletion;
  if (value === 'Отмечено') return <span class="od-sheet-mark is-checked"><CircleCheck size={16} aria-hidden="true" />{value}</span>;
  if (value === 'Не отмечено') return <span class="od-sheet-mark"><Circle size={16} aria-hidden="true" />{value}</span>;
  return <span class="od-neutral">{value || (order.isCustom ? '—' : 'Нет данных')}</span>;
}

function JournalOrderStatus({ order }: { order: DashboardOrder }) {
  const attention = !order.inReview ? '' : workSummary(order).remaining.length ? 'С остатком'
    : order.missingPrice ? 'Уточнить цену' : order.canClose ? 'К сверке' : '';
  return <><VisitStatus order={order} />{attention && <small class="od-sheet-phase">{attention}</small>}</>;
}

function OrderValue({ order, column, showMissingRate }: { order: DashboardOrder; column: OrderColumn; showMissingRate: boolean }) {
  switch (column) {
    case 'progress': {
      const { done, total } = workSummary(order);
      return total ? <Progress done={done} total={total} /> : <span class="od-neutral">{order.isCustom ? 'Кастомный' : 'Нет работ'}</span>;
    }
    case 'date': return <OrderDate order={order} />;
    case 'plannedDate':
    case 'dueDate':
    case 'createdDate':
    case 'closedDate': {
      const date = orderColumns[column].value(order);
      return date ? <time dateTime={date} title={formatOrderDay(date)}>{dayLabel(date)}</time> : '—';
    }
    case 'people': return <VisitPeople people={order.performers.length ? order.performers : order.people} empty="Не назначены" />;
    case 'location': return <VisitPlace location={order.location} />;
    case 'colour': return order.colour ? <VisitColour colour={order.colour} /> : '—';
    case 'completion': return <SheetCompletion order={order} />;
    case 'phase': return <JournalOrderStatus order={order} />;
    case 'amount': return order.catalogueKopeks !== null ? money(order.catalogueKopeks)
      : showMissingRate ? <span class="od-rate-missing">{order.catalogueRateMissing ? 'Ставка не указана' : 'Сумма недоступна'}</span>
        : order.catalogueRateMissing ? <span class="od-rate-missing">Уточнить</span>
        : <span class="od-neutral">{order.isCustom ? 'Вне прайса' : 'Нет данных'}</span>;
    case 'vin': return orderColumns.vin.value(order) || <span title="VIN не указан">—</span>;
    case 'instructions':
    case 'managerComment': {
      const message = orderColumns[column].value(order);
      return message ? <span class="od-cell-note" title={message}>{message}</span> : '—';
    }
    default: return orderColumns[column].value(order) || '—';
  }
}

function OrderRow<Column extends string>({ order, columns, definition, renderValue, sheetRow, openSheetRow }: {
  order: DashboardOrder; columns: Column[]; definition: Record<Column, ColumnHeading>;
  renderValue: (column: Column) => ComponentChildren; sheetRow?: AlfortMirrorRow; openSheetRow?: () => void;
}) {
  const action = sheetRow?.state === 'removed' ? 'Заказа больше нет' : openSheetRow ? 'Открыть строку' : 'Открыть заказ';
  const rowClass = 'owner-board-open od-grid od-row';
  const name = [action, order.vehicle, !columns.some(column => column === 'vehicle') && maskedVin(order.vin), sheetRow && 'строка ' + sheetRow.row_number,
    sheetRow && action !== order.phaseLabel && order.phaseLabel].filter(Boolean).join(' · ');
  const cells = <>
    {columns.map(column => <TableCell key={column} name={column} label={definition[column].label} inline>
      {renderValue(column)}
    </TableCell>)}
    <span class="od-open-icon" title={action}><ListIcon name="open" /></span>
  </>;
  return <article class={'owner-board-card od-order ' + weekdayClass(order.date)} data-order-id={order.id}
    data-alfort-row={sheetRow?.row_number} data-alfort-state={sheetRow?.state} data-visit-key={order.key}>
    {openSheetRow ? <button type="button" class={rowClass} onClick={openSheetRow} aria-description={name}>{cells}</button>
      : <a class={rowClass} href={order.href} aria-description={columns.some(column => column === 'vehicle') ? undefined : name}>
        {cells}
      </a>}
  </article>;
}

function AlfortOrderValue({ order, column, columns }: { order: AlfortJournalOrder; column: AlfortColumn; columns: AlfortColumn[] }) {
  const value = alfortOrderColumns[column].value(order);
  switch (column) {
    case 'vehicle': return <>
      <CompactedVehicle order={order} hideVin={columns.includes('vin')} hideColour={columns.includes('colour')} />
      {!columns.includes('phase') && <small class="od-sheet-phase">{order.phaseLabel}
        {order.sheetRow?.state === 'review' && <> · Строка {order.sheetRow.row_number}</>}
      </small>}
    </>;
    case 'date': return order.date && value
      ? <time dateTime={order.date} title={formatOrderDay(order.date)}>{value}</time> : value || '—';
    case 'vin': return maskedVin(order.vin) || '—';
    case 'colour': return order.colour ? <VisitColour colour={order.colour} /> : '—';
    case 'location': return <VisitPlace location={order.location} />;
    case 'phase': return <JournalOrderStatus order={order} />;
    case 'people': return order.snapshotPeople?.length ? value :
      <VisitPeople people={order.performers.length ? order.performers : order.people} empty="Не назначены" />;
    case 'completion': return <SheetCompletion order={order} />;
    case 'wrapping':
    case 'tint':
    case 'notes': {
      const note = column === 'wrapping' ? order.sheetRow?.raw.wrapping_note :
        column === 'tint' ? order.sheetRow?.raw.tint_note : undefined;
      return <span class="od-cell-note" title={[value, note].filter(Boolean).join('\n') || undefined}>{value || '—'}</span>;
    }
    default: return value || '—';
  }
}

function WorkValue({ row, column }: { row: OrderWorkRow; column: WorkColumn }) {
  const { order, work } = row;
  const value = workColumns[column].value(row);
  switch (column) {
    case 'vehicle': return <strong>{value}</strong>;
    case 'date': return <OrderDate order={order} />;
    case 'status': return <span class={'od-phase' + (work.status === 'completed' ? ' od-phase-completed' : '')}>
      {value || 'Состояние не указано'}
    </span>;
    case 'people': return value || 'Не назначены';
    default: return value || '—';
  }
}

function WorkRows({ rows, sorting }: { rows: OrderWorkRow[]; sorting: SortControls<WorkColumn> }) {
  return <div class="od-records" style={gridStyle(sorting)}>
    <div class="od-table">
      <TableHeading {...sorting} />
      <ul class="od-work-list">{rows.map(row => {
        const { order, work } = row;
        return <li key={order.key + '/' + work.id} data-order-id={order.id} data-work-id={work.id}>
          <a class="od-grid od-row" href={order.href}>
            {workColumnIds.map(column => <TableCell key={column} name={column} label={workColumns[column].label}>
              <WorkValue row={row} column={column} />
            </TableCell>)}
            <span class="od-open-icon"><ListIcon name="open" /></span>
          </a>
        </li>;
      })}</ul>
    </div>
  </div>;
}

function gridStyle<Column extends string>({ keys, columns }: SortControls<Column>) {
  const tracks = keys.map(column => columns[column]);
  return {
    '--od-columns': tracks.map(column => `minmax(${column.minWidth}rem, ${column.weight}fr)`).join(' ') + ' 1rem',
    '--od-tracks-width': (1 + tracks.reduce((width, column) => width + column.minWidth, 0)) + 'rem',
    '--od-column-gaps': keys.length,
  };
}

interface AlfortJournal {
  orders: AlfortJournalOrder[];
  sheetOrder: boolean;
  openRow: (id: string) => void;
}

export function DashboardOrderList({ orders, query = '', alfort }: {
  orders: DashboardOrder[]; query?: string; alfort?: AlfortJournal;
}) {
  const scope = parseDashboardScope(query);
  const params = new URLSearchParams(query);
  const workshop = params.get('status') === 'workshop';
  return <OrderJournal key={scope.week + '/' + scope.day + '/' + scope.metric + '/' + workshop}
    orders={orders} scope={scope} viewId={params.get('view')} alfort={alfort} workshop={workshop} />;
}

function OrderJournal({ orders, scope, viewId, alfort, workshop }: {
  workshop: boolean;
  orders: DashboardOrder[]; scope: DashboardScope; viewId: string | null; alfort?: AlfortJournal;
}) {
  const [stored, saveSettings, ready] = useOwnerPreference<OrderTableSettings>('orderTable', orderTableDefaults);
  const settings = useMemo(() => readOrderTableSettings(stored), [stored]);
  const scoped = Boolean(workshop || scope.week || scope.day || scope.metric !== 'orders');
  const view = settings.views.find(tab => tab.id === viewId && isVisibleOrderView(tab));
  const common = { scope, scoped, settings, view, ready, saveSettings, workshop };
  if (alfort && !scoped && !view) {
    const layout = settings.alfortMain;
    const sort = layout.sort || (alfort.sheetOrder ? null : { column: layout.columns.includes('date') ? 'date' as const : layout.columns[0],
      direction: 'asc' as const });
    const saveLayout = (next: TableLayout<AlfortColumn>) => saveSettings({ ...stored, alfortMain: next });
    return <Journal {...common} orders={alfort.orders} columns={alfortOrderColumns} layout={{ ...layout, sort }}
      changeColumns={columns => saveLayout({ columns, sort: layout.sort && columns.includes(layout.sort.column) ? layout.sort : null })}
      changeSort={newSort => saveLayout({ ...layout, sort: newSort })}
      onSheetOrder={alfort.sheetOrder ? () => saveLayout({ ...layout, sort: null }) : undefined}
      matchesOrder={matchesAlfortOrder} isSheetRow={order => Boolean(order.sheetRow)}
      renderRow={(order, columns) => <OrderRow key={order.key} order={order} columns={columns} definition={alfortOrderColumns}
        sheetRow={order.sheetRow} openSheetRow={order.openSheetCard && order.sheetRow ? () => alfort.openRow(order.sheetRow!.id) : undefined}
        renderValue={column => <AlfortOrderValue order={order} column={column} columns={columns} />} />}
      csv={(rows, columns) => [
        columns.map(column => alfortOrderColumns[column].label),
        ...rows.map(order => columns.map(column => alfortOrderColumns[column].value(order))),
      ]} />;
  }
  const layout = view ?? settings.main;
  const changeLayout = (next: OrderLayout) => {
    saveSettings(view ? { ...settings, views: settings.views.map(tab => tab.id === view.id ? { ...tab, ...next } : tab) }
      : { ...settings, main: next });
  };
  return <Journal {...common} orders={orders} columns={orderColumns} layout={layout}
    changeColumns={columns => changeLayout(withOrderColumns(layout, columns))}
    changeSort={sort => changeLayout({ ...layout, sort })} matchesOrder={matchesWorkOrder} csv={orderTableCsv}
    renderRow={(order, columns) => <OrderRow key={order.key} order={order} columns={columns} definition={orderColumns}
      renderValue={column => column === 'vehicle'
        ? <CompactedVehicle order={order} hideVin={columns.includes('vin')} hideColour={columns.includes('colour')} />
        : <OrderValue order={order} column={column} showMissingRate={scope.metric === 'amount'} />} />} />;
}

function Journal<Row extends DashboardOrder, Column extends string>({
  orders, columns, layout, changeColumns, changeSort, onSheetOrder, scope, scoped, settings, view, ready, saveSettings,
  matchesOrder, isSheetRow, renderRow, csv, workshop,
}: {
  workshop: boolean;
  orders: Row[]; columns: Record<Column, ColumnDefinition<Row>>; layout: TableLayout<Column>;
  changeColumns: (columns: Column[]) => void; changeSort: (sort: TableSort<Column>) => void;
  onSheetOrder?: () => void; scope: DashboardScope; scoped: boolean; settings: OrderTableSettings;
  view?: OrderView; ready: boolean; saveSettings: (settings: OrderTableSettings) => void;
  matchesOrder: (order: Row, query: string) => boolean; isSheetRow?: (order: Row) => boolean;
  renderRow: (order: Row, columns: Column[]) => ComponentChildren; csv: (rows: Row[], columns: Column[]) => string[][];
}) {
  const [query, setQuery] = useState('');
  const [day, setDay] = useState(scope.day);
  const [status, setStatus] = useState<StatusFilter>(workshop ? 'workshop' : 'all');
  const orderSorting: SortControls<Column> = {
    keys: layout.columns, columns, sort: layout.sort, ready, onSort: changeSort, onSheetOrder,
  };
  const workSorting: SortControls<WorkColumn> = {
    keys: workColumnIds, columns: workColumns, sort: settings.workSort, ready,
    onSort: workSort => saveSettings({ ...settings, workSort }),
  };
  const weekOrders = ordersInWeek(orders, scope.week);
  const dates = scope.week ? Array.from({ length: 7 }, (_, index) => shiftDate(scope.week, index)).filter(Boolean)
    : [...new Set([...orders.map(o => o.date), scope.day].filter(Boolean))].sort();
  const dated = dashboardMetricOrders(weekOrders, scope.metric).filter(o => !day || day === (o.date || noDate));
  const candidates = dated.filter(o => matchesStatus(o, status));
  const found = candidates.filter(o => matchesOrder(o, query));
  const matches = layout.sort ? sortTableRows(found, layout.sort, columns) : found;
  const workRows = scope.metric === 'works' || scope.metric === 'completedWorks'
    ? sortTableRows(dashboardWorkRows(candidates, scope.metric).filter(({ order, work }) =>
      matchesWorkOrder({ ...order, people: work.people, works: [work] }, query)), settings.workSort, workColumns)
    : null;
  const count = workRows?.length ?? matches.length;
  const amounts = scope.metric === 'amount' ? dashboardCatalogueTotal(matches) : null;
  const inArchive = (order: Row) => !order.isCustom && order.archived && (layout.sort !== null || !isSheetRow?.(order));
  const archived = matches.filter(inArchive);
  const current = matches.filter(o => !inArchive(o));
  const filtered = Boolean(scoped || query.trim() || day || status !== 'all');
  const reset = () => { setQuery(''); setDay(''); setStatus('all'); };
  const toolbar = <header class="od-toolbar">
      <h2 class={scoped ? '' : 'sr-only'}>{workshop ? 'В мастерской' : scoped ? metricLabels[scope.metric] : 'Список заказов'}</h2>
      <label class="od-search"><ListIcon name="search" /><input type="search" aria-label="Поиск заказов"
        placeholder="Автомобиль или VIN" value={query} onInput={e => setQuery(e.currentTarget.value)} /></label>
      <label class="od-select"><select aria-label="Статус заказа" value={status}
        onChange={e => setStatus(e.currentTarget.value as StatusFilter)}>
        <option value="all">{filters.all}</option>
        <optgroup label="Этапы">
          {(['review', 'working', 'planned', 'returned', 'closed'] as const).map(value =>
            <option key={value} value={value}>{filters[value]}</option>)}
        </optgroup>
        <optgroup label="Дополнительно">
          {(['active', 'workshop', 'completed', 'cancelled'] as const).map(value =>
            <option key={value} value={value}>{filters[value]}</option>)}
        </optgroup>
      </select><ListIcon name="chevron" /></label>
      <label class={'od-day' + (day ? ' od-day-active' : '')} title={day ? day === noDate ? 'Без даты' : formatOrderDay(day) : 'Фильтр по дате'}>
        <ListIcon name="calendar" />
        <select aria-label="День заказа" value={day} onChange={e => setDay(e.currentTarget.value)}>
          <option value="">{scope.week ? 'Вся неделя' : 'Все даты'}</option>
          {dates.map(date => <option key={date} value={date}>{formatOrderDay(date)}</option>)}
          {!scope.week && orders.some(o => !o.date) && <option value={noDate}>Без даты</option>}
        </select>
      </label>
      {workRows ? <CompactSort {...workSorting} /> : <CompactSort {...orderSorting} />}
      <div class="od-toolbar-actions">
        <button type="button" class="od-export" disabled={!count} onClick={() => downloadCsv(
          workRows ? workTableCsv(workRows) : csv([...current, ...archived], layout.columns),
          day || scope.week, workRows ? 'works' : 'orders')}
          aria-label="Экспорт" title="Скачать текущую выборку в CSV"><ListIcon name="download" /><span>Экспорт</span></button>
      </div>
    </header>;
  const stages = [['all', 'Все'], ['review', 'На проверке'], ['working', 'В работе'],
    ['planned', 'В плане'], ['returned', 'Возврат'], ['closed', 'Закрытые']] as const;
  return <section class="owner-board od-list"
    aria-label={scoped ? metricLabels[scope.metric] : 'Список заказов'}>
    {!scoped && <div class="od-stages" role="group" aria-label="Этапы заказов">
      {stages.map(([id, label]) => <button key={id} type="button" aria-pressed={status === id} onClick={() => setStatus(id)}>
        {label} <span>{dated.filter(o => matchesStatus(o, id)).length}</span>
      </button>)}
    </div>}
    {scoped ? toolbar : <OrderViewControls key={view?.id || 'main'} settings={settings} view={view} layout={layout} ready={ready}
      columns={columns} changeColumns={changeColumns} saveSettings={saveSettings}>{toolbar}</OrderViewControls>}
    {filtered && <div class="od-applied">
      {scope.week && <span class="od-scope">Неделя {shortDay(scope.week)} – {shortDay(lastDayOfWeek(scope.week))}</span>}
      {day && <span class="od-scope">{day === noDate ? 'Без даты' : formatOrderDay(day)}</span>}
      <span aria-live="polite">{workRows ? 'Работ' : 'Найдено заказов'} · {count}</span>
      {amounts && count > 0 && <span aria-live="polite">{amounts.missing ? 'Заказов без полной суммы · ' + amounts.missing
        : amounts.total !== null ? 'Всего по прайсу · ' + money(amounts.total) : 'Общая сумма недоступна'}</span>}
      {scoped ? <a href={orderViewHref(view?.id)}>Сбросить фильтры</a> : <button type="button" onClick={reset}>Сбросить фильтры</button>}
    </div>}
    {workRows ? <WorkRows rows={workRows} sorting={workSorting} /> : <div class="od-records" style={gridStyle(orderSorting)}>
      <div class="owner-board od-table">
        <TableHeading {...orderSorting} />
        <div class="owner-board-list od-body">{current.map(o => renderRow(o, layout.columns))}</div>
        {archived.length > 0 && <details class="owner-archive od-archive" open={filtered || undefined}>
          <summary>Архив <span>{archived.length}</span></summary>
          <div class="owner-board-list od-body">{archived.map(o => renderRow(o, layout.columns))}</div>
        </details>}
      </div>
    </div>}
    {!count && <div class="od-empty" role="status"><ListIcon name={filtered ? 'search' : 'list'} />
      <strong>{workRows ? 'Работы не найдены' : filtered ? 'Заказы не найдены' : 'Заказов пока нет'}</strong></div>}
  </section>;
}
