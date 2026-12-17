import { useState } from 'preact/hooks';
import type { Navigate } from './workspace-types';
import { workReport } from './work-report';
import { useOwnerData, useResource } from './owner-data';

export function Reports({ navigate }: { navigate: Navigate }) {
  const store = useOwnerData();
  const { data: orders, failed } = useResource(store.orders);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [worker, setWorker] = useState('');
  const status = failed ? 'error' : orders ? 'ready' : 'loading';
  const { staff, valid, results, counts, unfinished, blocked } = workReport(orders ?? [], { start, end, worker });
  return (
    <section class="reports-workspace">
      <div class="order-toolbar">
        <button class="button" onClick={() => void store.refreshBoard()}>
          Обновить отчёт
        </button>
      </div>
      <div class="form-grid">
        <label>
          С даты
          <input type="date" value={start} onInput={(e) => setStart(e.currentTarget.value)} />
        </label>
        <label>
          По дату
          <input type="date" value={end} onInput={(e) => setEnd(e.currentTarget.value)} />
        </label>
        <label>
          Механик
          <select value={worker} onChange={(e) => setWorker(e.currentTarget.value)}>
            <option value="">Вся команда</option>
            {[...staff]
              .sort((a, b) => a[1].localeCompare(b[1], 'ru'))
              .map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
          </select>
        </label>
      </div>
      <p class="field-hint">Даты выполнения по времени мастерской · Минск.</p>
      {!valid && <p role="alert">Дата начала должна быть раньше даты окончания или совпадать с ней.</p>}
      {status === 'loading' && <p role="status">Загружаем результаты…</p>}
      {status === 'error' && (
        <p role="alert">
          Не удалось обновить отчёт. {orders && 'Показаны последние загруженные данные. '}
          Проверьте подключение и повторите попытку.
        </p>
      )}
      {orders && valid && (
        <>
          <section class="operational-report">
            <h2>Выполненные работы</h2>
            <p>
              <strong>{results.length}</strong> за выбранный период
            </p>
            {[...counts]
              .filter(([id]) => !worker || worker === id)
              .map(([id, n]) => (
                <p key={id}>
                  {staff.get(id)} · участий: {n}
                </p>
              ))}
          </section>
          <div class="order-list">
            {results.length === 0 && <p>За выбранный период завершённых работ нет.</p>}
            {results.map(({ order, task, people, completedAt }) => (
              <article key={task.id} class="order-card">
                <strong>
                  {order.vehicle} · {task.work_name}
                </strong>
                <p>
                  {new Date(completedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk' })} ·{' '}
                  {people.map(person => person.name).join(', ')}
                </p>
                <button class="button button-small" aria-label={'Открыть заказ · ' + order.vehicle}
                  onClick={() => navigate('orders', order.id)}>
                  Открыть заказ
                </button>
              </article>
            ))}
          </div>
        </>
      )}
      {orders && (
        <section class="operational-report">
          <h2>Сейчас в работе</h2>
          <p>Незавершённых работ: {unfinished} · с приостановкой: {blocked}</p>
        </section>
      )}
    </section>
  );
}
