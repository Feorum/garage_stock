const OWNER = [
  { id: 'today', label: 'Сегодня', icon: 'today' },
  { id: 'orders', label: 'Заказы', icon: 'orders' },
  { id: 'home', label: 'Расписание', icon: 'calendar' },
  { id: 'shift', label: 'К закрытию', icon: 'review' },
  { id: 'reports', label: 'Отчёты', icon: 'reports' },
  { id: 'mechanics', label: 'Механики', icon: 'team' },
  { id: 'settings', label: 'Настройки', icon: 'settings' },
  { id: 'more', label: 'Ещё', icon: 'menu' },
];
const MECHANIC = [
  { id: 'my-work', label: 'Мои работы', icon: 'clipboard' },
  { id: 'calendar', label: 'Календарь', icon: 'calendar' },
  { id: 'history', label: 'История', icon: 'history' },
  { id: 'my-pay', label: 'Мои выплаты', icon: 'finance' },
];
export const financialTools = [
  { id: 'act-payments', label: 'Оплата актов', icon: 'document', hint: 'Статусы выданных актов и поступления ALFORT' },
  { id: 'cash-flow', label: 'Движение денег', icon: 'cash', hint: 'Поступления, выплаты и расходы по дате операции' },
  { id: 'pay', label: 'Распределение оплаты', icon: 'team', hint: 'Начисления исполнителям за выполненную работу' },
  { id: 'order-results', label: 'Результат по заказам', icon: 'reports', hint: 'Расчёты по дате работ' },
  { id: 'ledger', label: 'Учёт бизнеса', icon: 'book', hint: 'Отдельная книга владельца' },
];
export const settingsTools = [
  { id: 'settings/account', label: 'Учётная запись', icon: 'profile', hint: 'Личный профиль и вход' },
  { id: 'sheets', label: 'Подключения таблиц', icon: 'sheets', hint: 'ALFORT и источники заявок' },
  { id: 'mechanics', label: 'Механики', icon: 'team', hint: 'Доступ и ставки' },
  { id: 'settings/views', label: 'Виды заказов', icon: 'today', hint: 'Сохранённые столбцы и сортировка' },
];
export const moreTools = OWNER.filter(item => ['home', 'shift', 'mechanics', 'settings'].includes(item.id));
export const ownerReportTools = [
  { href: '#reports/activity', label: 'Отчёт по работам' },
  { href: '#finance', label: 'Финансовые инструменты' },
  ...[...financialTools, ...settingsTools.filter(t => t.id !== 'mechanics')].map(t => ({ href: '#' + t.id, label: t.label })),
];

export function getSections(role) {
  if (role === 'admin') return OWNER;
  if (role === 'mechanic') return MECHANIC;
  return [];
}

export function isOwnerOrderDetail(section, record) {
  return section === 'orders' && Boolean(record) && !['new', 'custom-new'].includes(record);
}

export function resolveRoute(role, hash = '') {
  const [path, query = ''] = hash.replace(/^#/, '').split('?', 2);
  let [id, rawRecord, view] = path.split('/');
  if (role === 'admin') {
    if (id === 'shift' && rawRecord) id = 'orders';
    if (id === 'orders' && ['tools', 'attention'].includes(rawRecord)) rawRecord = undefined;
  }
  if (role === 'mechanic' && ['shift', 'assigned', 'manager-orders'].includes(id)) id = 'my-work';
  const sections = getSections(role);
  // Keep old bookmarks valid, but give financial tools a single navigation parent.
  const finance = role === 'admin' && (id === 'finance'
    ? { id, label: 'Финансы' }
    : financialTools.find(t => t.id === id));
  const settings = role === 'admin' && settingsTools.find(t =>
    t.id === 'sheets' ? id === 'sheets' : t.id === 'settings/' + rawRecord && id === 'settings');
  const tool = finance || settings;
  const match = sections.find(item => item.id === (finance ? 'reports' : settings ? 'settings' : id));
  const section = match || sections[0];
  // Calendar work links carry a week and an exact standard visit. An arbitrary
  // calendar suffix must never fall back to a legacy task or custom order id.
  if (role === 'mechanic' && match?.id === 'calendar') {
    const visit = /^calendar\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9_-]{1,100})$/.exec(path);
    return { section, id: section.id, record: visit?.[2], view: visit?.[1], query, label: section.label };
  }
  const record = match && !['home', 'today', 'mechanics', 'more', 'calendar', 'my-pay'].includes(match.id) &&
    /^[A-Za-z0-9_-]{1,100}$/.test(rawRecord || '') ? rawRecord : undefined;
  return { section, id: tool ? id : section?.id, record, view, query, label: tool ? tool.label : section?.label };
}
export function resolveSection(role, hash = '') { return resolveRoute(role, hash).section; }
