const OWNER = [
  { id: 'shift', label: 'К закрытию', icon: 'review' },
  { id: 'home', label: 'Главная', icon: 'home' },
  { id: 'orders', label: 'Все заказы', icon: 'orders' },
  { id: 'reports', label: 'Отчёты и история', icon: 'book' },
  { id: 'mechanics', label: 'Механики', icon: 'team' },
];
const MECHANIC = [
  { id: 'my-work', label: 'Мои работы', icon: 'orders' },
  { id: 'history', label: 'История', icon: 'history' },
];
const OWNER_TOOLS = {
  'order-results': { tab: 'reports', label: 'Результат по заказам' },
  'cash-flow': { tab: 'reports', label: 'Движение денег' },
  'act-payments': { tab: 'reports', label: 'Оплата актов' },
  pay: { tab: 'reports', label: 'Распределение оплаты' },
  ledger: { tab: 'reports', label: 'Учёт бизнеса' },
  sheets: { tab: 'orders', label: 'Подключения таблиц' },
};
export const ownerReportTools = [
  { href: '#reports/activity', label: 'Отчёт по работам' },
  ...Object.entries(OWNER_TOOLS).map(([id, tool]) => ({ href: '#' + id, label: tool.label })),
];
export function getSections(role) {
  if (role === 'admin') return OWNER;
  if (role === 'mechanic') return MECHANIC;
  return [];
}
// A saved order opens over the current list. Creation opens a full page.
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
  const tool = role === 'admin' && Object.hasOwn(OWNER_TOOLS, id) ? OWNER_TOOLS[id] : undefined;
  const personalPay = role === 'mechanic' && id === 'my-pay';
  const match = sections.find(item => item.id === (personalPay ? 'history' : tool?.tab || id));
  const section = match || sections[0];
  const record = !['home', 'mechanics'].includes(match?.id) && match && /^[A-Za-z0-9_-]{1,100}$/.test(rawRecord || '') ? rawRecord : undefined;
  const routeId = tool || personalPay ? id : section?.id;
  return { section, id: routeId, record, view, query, label: personalPay ? 'Мои выплаты' : tool?.label || section?.label };
}
export function resolveSection(role, hash = '') { return resolveRoute(role, hash).section; }
