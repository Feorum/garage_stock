import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { subscribeBoardUpdates } from './board-updates';
import { validPreference, type CalendarLayout, type CalendarPreference, type CalendarWeek } from './mechanic-calendar-model';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

export function useMechanicWeek(client: Client, profileId: string, start: string, inOrder: boolean) {
  const [snapshot, setSnapshot] = useState<{ start: string; data: CalendarWeek | null }>();
  const [preference, setPreference] = useState<CalendarPreference | null>(null);
  const [pending, setPending] = useState<CalendarLayout | null>(null);
  const [warning, setWarning] = useState('');
  const saving = useRef(false);
  const reload = useRef<() => void>(() => {});
  const refresh = useCallback(() => reload.current(), []);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // The card independently rechecks the visit. Do not let a background read
  // (including recovery from a lost preference reply) unmount a live form.
  const paused = inOrder && snapshot?.start === start && !!snapshot.data;
  useEffect(() => {
    if (paused) return;
    const ctl = new AbortController();
    let sequence = 0;
    async function read() {
      const current = ++sequence;
      try {
        const data = await readRpc<CalendarWeek>(client, 'garage_mechanic_week', { p_start: start }, ctl.signal);
        if (ctl.signal.aborted || current !== sequence) return;
        if (!validPreference(data) || !Array.isArray(data.visits)) throw new Error('Invalid calendar response');
        setSnapshot({ start, data });
        setPreference(prev => prev && prev.version > data.version ? prev : { layout: data.layout, version: data.version });
      } catch {
        if (!ctl.signal.aborted && current === sequence) setSnapshot({ start, data: null });
      }
    }
    const resume = () => { if (!document.hidden && navigator.onLine) void read(); };
    reload.current = read;
    void read();
    const disconnect = subscribeBoardUpdates(client, profileId, resume, undefined, 'calendar', false);
    const timer = window.setInterval(resume, 30000);
    window.addEventListener('focus', resume);
    window.addEventListener('online', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      ctl.abort();
      reload.current = () => {};
      disconnect();
      window.removeEventListener('focus', resume);
      window.removeEventListener('online', resume);
      document.removeEventListener('visibilitychange', resume);
      window.clearInterval(timer);
    };
  }, [client, profileId, start, paused]);

  async function choose(layout: CalendarLayout) {
    if (!preference || saving.current || preference.layout === layout) return;
    saving.current = true;
    setPending(layout);
    setWarning('');
    try {
      const result = await readRpc<CalendarPreference>(client, 'garage_save_mechanic_calendar', {
        p_mechanic_id: profileId, p_layout: layout, p_expected_version: preference.version,
      });
      if (!validPreference(result) || result.layout !== layout || result.version !== preference.version + 1)
        throw new Error('Unconfirmed preference');
      if (mounted.current) setPreference(prev => prev && prev.version > result.version ? prev : result);
    } catch (e) {
      if (!mounted.current) return;
      setWarning((e as { code?: string })?.code === '40001'
        ? 'Вид изменён на другом устройстве. Проверьте текущий выбор.'
        : 'Не удалось подтвердить сохранение вида. Проверьте подключение и выберите вид ещё раз.');
      // The response may have been lost after a successful save. Never retry
      // automatically against a more recent version from a different device.
      refresh();
    } finally {
      saving.current = false;
      if (mounted.current) setPending(null);
    }
  }

  return {
    visits: snapshot?.start === start ? snapshot.data?.visits ?? null : undefined,
    layout: pending ?? preference?.layout ?? 'rows', saving: !!pending, ready: !!preference,
    choose, refresh, warning, dismissWarning: () => setWarning(''),
  };
}
