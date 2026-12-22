import { useEffect, useRef, useState } from 'preact/hooks';
import { Download } from 'lucide-preact';
import { downloadCsv } from './download-csv';
import { fetchMonth, journalError } from './owner-journal-data';
import {
  entryKind,
  isIncome,
  journalKinds,
  type Cursor,
  type Entry,
  type Filter,
  type Journal,
} from './owner-journal-model';
import { entryInfo, methods } from './owner-journal-ui';
import type { Client } from './workspace-types';

export function journalCsv(rows: Entry[]) {
  return [
    [
      'Дата',
      'Операция',
      'Получатель или плательщик',
      'Основание',
      'Способ',
      'Поступило, BYN',
      'Списано, BYN',
      'Состояние',
      'Исходная сумма, BYN',
      'Примечание',
    ],
    ...rows.map(row => {
      const mark = row.kind === 'mechanic_unpaid';
      const cents = BigInt(row.amount_kopeks);
      const original = mark ? '' : String(cents / 100n) + ',' + String(cents % 100n).padStart(2, '0');
      const counted = row.voided_at ? '' : original;
      return [
        row.moved_on,
        journalKinds[entryKind(row)],
        row.payee || '',
        entryInfo(row),
        methods[row.method],
        isIncome(row) ? counted : '',
        !isIncome(row) ? counted : '',
        row.voided_at ? 'Отменено' : mark ? 'Без движения денег' : 'Проведено',
        original,
        row.note || '',
      ];
    }),
  ];
}

export function JournalExport({
  client,
  month,
  search,
  filter,
  voided,
  report,
  disabled,
}: {
  client: Client;
  month: string;
  search: string;
  filter: Filter;
  voided: boolean;
  report: Journal;
  disabled: boolean;
}) {
  const request = useRef<AbortController>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setBusy(false);
    setError('');
    return () => {
      request.current?.abort();
      request.current = undefined;
    };
  }, [client, month, filter, search, voided, report.snapshot]);

  async function exportSelection() {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      // Always re-authorize on PostgreSQL, even for one already visible page.
      // All pages must still belong to the exact selected revision.
      const rows: Entry[] = [];
      let cursor: Cursor | null = null;
      do {
        const page: Journal = await fetchMonth(
          client,
          month,
          search,
          filter,
          voided,
          controller.signal,
          cursor,
          report.snapshot
        );
        if (controller.signal.aborted) return;
        if (page.snapshot !== report.snapshot || (page.next && !page.rows.length)) throw { code: '40001' };
        rows.push(...page.rows);
        cursor = page.next;
        if (rows.length > report.selection.count) throw { code: '40001' };
      } while (cursor);
      if (rows.length !== report.selection.count || new Set(rows.map(r => r.event_key)).size !== rows.length)
        throw { code: '40001' };
      downloadCsv(journalCsv(rows), month, 'journal');
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          (cause as { code?: string })?.code === '40001'
            ? 'Состав журнала изменился. Обновите журнал и повторите выгрузку.'
            : journalError(cause)
        );
    } finally {
      if (!controller.signal.aborted) {
        request.current = undefined;
        setBusy(false);
      }
    }
  }
  return (
    <>
      <button
        type="button"
        class="jr-action"
        disabled={busy || disabled || !report.selection.count}
        onClick={() => void exportSelection()}
      >
        <Download size={15} aria-hidden="true" />
        {busy ? 'Готовим файл…' : 'Экспорт выборки'}
      </button>
      {error && (
        <p role="alert" class="jr-error">
          {error}
        </p>
      )}
    </>
  );
}
