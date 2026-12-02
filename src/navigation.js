const OWNER = [
  { id: 'home', label: 'Главная', icon: 'home' },
  { id: 'shift', label: 'На проверке', icon: 'review' },
  { id: 'orders', label: 'Все заказы', icon: 'orders' },
  { id: 'reports', label: 'Отчёты и история', icon: 'book' },
  { id: 'mechanics', label: 'Механики', icon: 'team' },
];
const MECHANIC = [
  { id: 'shift', label: 'Заказы владельца', icon: 'B' },
  { id: 'manager-orders', label: 'Заказы менеджеров', icon: 'G' },
  { id: 'history', label: 'История', icon: 'history' },
];
const OWNER_TOOLS = {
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
  const sections = getSections(role);
  const tool = role === 'admin' && Object.hasOwn(OWNER_TOOLS, id) ? OWNER_TOOLS[id] : undefined;
  const legacy = role === 'mechanic' && ['assigned', 'my-work'].includes(id);
  const match = sections.find(item => item.id === (tool?.tab || id));
  const section = match || sections[0];
  const record = !['home', 'mechanics'].includes(match?.id) && (match || legacy) && /^[A-Za-z0-9_-]{1,100}$/.test(rawRecord || '') ? rawRecord : undefined;
  const routeId = (tool || legacy) ? id : section?.id;
  return { section, id: routeId, record, view, query, label: tool?.label || section?.label };
}
export function resolveSection(role, hash = '') { return resolveRoute(role, hash).section; }
