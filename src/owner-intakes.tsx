import { useState } from 'preact/hooks';
import { isAlfortSource, matchingAlfortFields, sourceText } from './alfort-source';
import { maskedVin } from './dashboard-order-table';
import { compareOrderDays, formatOrderDay, orderDay } from './order-calendar';
import { intakeAlfortSource, type OwnerIntake } from './owner-model';
import './owner-intakes.css';

export function isPendingManagerIntake(intake: OwnerIntake) {
  return intake.status === 'pending' && !intake.order_id;
}

export function isHistoricalAlfortIntake(intake: OwnerIntake) {
  return !intake.order_id && ['history', 'source_completed'].includes(intake.status) && !!intakeAlfortSource(intake);
}

const intakeIssues: Record<string, string> = {
  NO_APPROVED_TASKS: 'Выберите запрошенные менеджером работы из каталога.',
  INVALID_PLANNED_DATE: 'Укажите полную плановую дату.',
  INVALID_VIN: 'Подтвердите VIN автомобиля.',
  INVALID_MANAGER: 'Подтвердите имя менеджера.',
  INVALID_VEHICLE: 'Укажите автомобиль.',
  UNKNOWN_VEHICLE_GROUP: 'Выберите подходящую группу автомобилей.',
  DUPLICATE_SOURCE_KEY: 'Проверьте повторяющиеся строки таблицы перед публикацией.',
  DUPLICATE_SOURCE_IDENTITY: 'Сверьте повторяющиеся строки одного визита.',
  DUPLICATE_SOURCE_OBSERVATION: 'Сверьте все повторяющиеся строки этого визита.',
  SOURCE_IDENTITY_CHANGED: 'Сверьте плановую дату и VIN визита с исходной строкой.',
  ALFORT_PENDING_REQUIRES_REVIEW: 'Данные GPT ALFORT изменились до подтверждения импорта. Сверьте исходную строку.',
  ALFORT_HISTORY_CONFLICT: 'В таблице исчез прежний визит с этим VIN. Публикация заблокирована. Если визиты разные, обе строки должны быть в таблице.',
  COMPLETED_HISTORY_REOPENED: 'Визит уже есть в истории GPT ALFORT. Сверьте изменения в таблице.',
  SOURCE_MARKED_COMPLETED: 'Визит отмечен как готовый в GPT ALFORT. Проверьте его состояние в приложении.',
  CONFIDENTIAL_NOTE_REQUIRES_REVIEW: 'Проверьте текст, содержащий закрытые финансовые сведения.',
  UNKNOWN_WRAPPING_WORK: 'Уточните перечень работ по оклейке.',
  UNKNOWN_TINT_WORK: 'Уточните перечень работ по тонировке.',
};

export function IntakeIssues({ intake }: { intake: OwnerIntake }) {
  const issues = [...new Set(intake.issues)];
  return <>
    {intake.source_changed && <p class="notice">Заявка в таблице изменилась. Сверьте исходный и актуальный текст.</p>}
    {issues.length > 0 && <ul>{issues.map(issue =>
      <li key={issue}>{intakeIssues[issue] || 'Проверьте исходную заявку.'}</li>
    )}</ul>}
  </>;
}

export function ManagerIntakes({ intakes, failed, retry, attention = false }: {
  intakes: OwnerIntake[] | null;
  failed: boolean;
  retry(): void;
  attention?: boolean;
}) {
  const pending = (intakes ?? []).filter(isPendingManagerIntake).map(intake => ({
    intake,
    vehicle: String(intake.suggested_order?.vehicle || intake.latest?.vehicle || intake.original?.vehicle || 'Автомобиль не указан'),
    day: orderDay(intake.suggested_order || {}),
  })).sort((a, b) => compareOrderDays(a.day, b.day) || a.vehicle.localeCompare(b.vehicle, 'ru') || a.intake.id.localeCompare(b.intake.id));
  if (!attention && !failed && !pending.length) return null;

  const Heading = attention ? 'h3' : 'h2';
  return <section class="owner-intakes" aria-labelledby="owner-intakes-heading">
    <Heading id="owner-intakes-heading">Заявки менеджеров{attention && !failed && intakes &&
      <span aria-hidden="true"> · {pending.length}</span>}</Heading>
    {failed ? <p class="notice" role="alert">Не удалось загрузить заявки менеджеров.{' '}
      <button type="button" class="button" onClick={retry}>Повторить загрузку заявок</button>
    </p> : pending.length ? <ul class="owner-intake-list">{pending.map(({ intake, vehicle, day }) => {
      const manager = intake.suggested_order?.manager_label || intake.latest?.manager_label || intake.original?.manager_label;
      const vin = intake.suggested_order?.vin || intake.latest?.vin || intake.original?.vin;
      const origin = [typeof vin === 'string' && maskedVin(vin), String(manager || ''), intake.source_name, intake.row_numbers?.length && 'Строки ' + intake.row_numbers.join(', ')].filter(Boolean);
      return <li class="owner-board-card" key={intake.id} data-manager-intake-id={intake.id}>
        <a class="owner-intake-link" href={'#orders/intake-' + encodeURIComponent(intake.id) + '/review'}>
          <span class="owner-intake-label">
            <strong>{vehicle}</strong>
            {(day || origin.length > 0) && <small>
              {day && <time dateTime={day}>{formatOrderDay(day)}</time>}
              {day && origin.length > 0 && ' · '}{origin.join(' · ')}
            </small>}
          </span>
          <span class="owner-intake-action">Проверить заявку</span>
        </a>
      </li>;
    })}</ul> : <p class="owner-board-empty" role={intakes ? undefined : 'status'}>
      {intakes ? 'Нет заявок на проверке.' : 'Загружаем заявки менеджеров…'}
    </p>}
  </section>;
}

export function AlfortIntakeArchive({ intakes, failed, retry, history }: {
  intakes: OwnerIntake[] | null;
  failed: boolean;
  retry(): void;
  history: boolean;
}) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(10);
  const entries = (intakes || []).flatMap(intake => {
    const source = intakeAlfortSource(intake);
    const include = source && !intake.order_id && !isPendingManagerIntake(intake) &&
      isHistoricalAlfortIntake(intake) === history;
    const day = orderDay(intake.suggested_order || {}) || orderDay({ planned_date: intake.source_key?.split('|')[0] });
    return include ? [{ intake, source, day }] : [];
  }).sort((a, b) => b.day.localeCompare(a.day) ||
    sourceText(a.source.vehicle).localeCompare(sourceText(b.source.vehicle), 'ru') || a.intake.id.localeCompare(b.intake.id));
  const needle = query.trim().toLocaleLowerCase('ru-RU');
  const results = entries.filter(({ intake, source }) => !needle ||
    [source, intake.original, ...(intake.observations || []).map(row => row.raw),
      ...(intake.original_observations || []).map(row => row.raw)].some(raw => isAlfortSource(raw) &&
        matchingAlfortFields(raw).some(value => value.toLocaleLowerCase('ru-RU').includes(needle))));
  if (!entries.length && !(failed && history)) return null;

  const label = history ? 'История GPT ALFORT' : 'Другие строки GPT ALFORT';
  const content = <>
    {failed && <p class="notice" role="alert">Не удалось обновить строки GPT ALFORT.{' '}
      <button type="button" class="button" onClick={retry}>Повторить загрузку</button>
    </p>}
    {entries.length > 0 && <>
      {history && <label class="alfort-archive-search">
        <span>Поиск по истории GPT ALFORT</span>
        <input type="search" value={query} placeholder="Автомобиль, VIN, место"
          onInput={event => { setQuery(event.currentTarget.value); setLimit(10); }} />
      </label>}
      {results.length ? <ul class="owner-intake-list">{results.slice(0, limit).map(({ intake, source, day }) =>
        <li class="owner-board-card" key={intake.id} data-manager-intake-id={intake.id}>
          <a class="owner-intake-link" href={'#orders/intake-' + encodeURIComponent(intake.id)}>
            <span class="owner-intake-label">
              <strong>{sourceText(source.vehicle) || 'Автомобиль не указан'}</strong>
              <small>{[
                day ? formatOrderDay(day) : sourceText(source.date),
                maskedVin(sourceText(source.vin)),
                sourceText(source.location),
                intake.status === 'identity_review' ? 'Сверьте визиты' : '',
                intake.source_missing ? 'Строка отсутствует в таблице' : '',
              ].filter(Boolean).join(' · ')}</small>
            </span>
            <span class="owner-intake-action">Открыть строку</span>
          </a>
        </li>)}
      </ul> : <p class="owner-board-empty">Подходящих строк нет.</p>}
      {results.length > limit && <button type="button" class="button" onClick={() => setLimit(limit + 10)}>
        Показать ещё · {Math.min(10, results.length - limit)}
      </button>}
    </>}
  </>;
  return history
    ? <details class="owner-intakes alfort-archive" aria-label={label} data-alfort-history="" open>
      <summary class="alfort-archive-summary"><h2>{label}</h2></summary>
      {content}
    </details>
    : <section class="owner-intakes alfort-archive" aria-label={label}><h2>{label}</h2>{content}</section>;
}
