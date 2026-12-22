import { Calculator, Camera, FileText, LayoutPanelTop, Pencil, Tag } from 'lucide-preact';

const labels = {
  overview: 'Обзор', prices: 'Цены', payroll: 'Оплата механиков', edit: 'Изменить заказ',
  create: 'Данные заказа', photos: 'Фото', documents: 'Документы',
};
const icons = { overview: LayoutPanelTop, prices: Tag, payroll: Calculator, edit: Pencil, create: Pencil, photos: Camera, documents: FileText };
export type OrderSection = keyof typeof labels;

export function OrderSectionBar({ sections, selected, change, payrollLabel = labels.payroll, photoCount }: {
  sections: OrderSection[]; selected: OrderSection; change: (key: OrderSection) => void; payrollLabel?: string; photoCount?: number;
}) {
  return <div class="order-section-bar" role="group" aria-label="Разделы заказа">
    {sections.map(key => {
      const Icon = icons[key];
      return <button type="button" key={key} aria-pressed={selected === key} onClick={() => change(key)}>
        <Icon size={16} aria-hidden="true" />{key === 'payroll' ? payrollLabel : labels[key]}
        {key === 'photos' && photoCount != null && <span class="visit-count" aria-hidden="true">{photoCount}</span>}
      </button>;
    })}
  </div>;
}

export function PhotoShortcut({ open }: { open: () => void }) {
  return <button type="button" class="order-photo-shortcut" onClick={open}>
    <Camera size={16} aria-hidden="true" />Фото к заказу
  </button>;
}
