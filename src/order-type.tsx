import { useState } from 'preact/hooks';
import { Modal } from './interface';

export function OrderType({ custom = false, change, dirty = false, disabled }: {
  custom?: boolean; dirty?: boolean; disabled?: boolean; change(): void;
}) {
  const [confirm, setConfirm] = useState(false);
  const original = custom ? 'custom' : 'standard';
  return <>
    <label class="order-field order-type">Тип заказа
      <select value={original} disabled={disabled} onChange={event => {
        if (event.currentTarget.value === original) return;
        event.currentTarget.value = original;
        if (dirty) setConfirm(true);
        else change();
      }}>
        <option value="standard">Стандарт</option><option value="custom">Кастомный</option>
      </select>
    </label>
    {confirm && <Modal title="Сменить тип заказа?" className="order-type-confirm" dismiss={() => setConfirm(false)}>
      <h2>Сменить тип заказа?</h2>
      <p>Откроется пустая форма. Введённые данные и выбранные работы будут потеряны.</p>
      <div class="button-row">
        <button type="button" class="button" onClick={() => setConfirm(false)}>Продолжить заполнение</button>
        <button type="button" class="button button-danger" onClick={() => { setConfirm(false); change(); }}>Сменить тип</button>
      </div>
    </Modal>}
  </>;
}
