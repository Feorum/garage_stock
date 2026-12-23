import { useLayoutEffect, useRef } from 'preact/hooks';
import { useSyncExternalStore } from 'preact/compat';
import { useMechanicData } from './mechanic-data';
import { workVisit, type CalendarWeek } from './mechanic-calendar-model';
import { useResource } from './workspace-resource';

export function useMechanicWeek(start: string, recordId?: string) {
  const store = useMechanicData();
  const resource = store.week(start);
  const { data, loaded, failed } = useResource(resource);
  const { saved, pending, warning } = useSyncExternalStore(store.subscribeChoice, store.getChoice);
  useLayoutEffect(() => {
    const cached = resource.get().data;
    const leave = store.showWeek(start, !!recordId);
    if (recordId && cached && !cached.visits.some(v => v.id === recordId && workVisit(v)))
      void resource.refresh();
    return leave;
  }, [store, resource, start, recordId]);

  // A refresh of the list behind a work card must not unmount the active
  // form. Its own scoped reader independently checks current access.
  const opened = useRef<{ start: string; recordId: string; week: CalendarWeek }>();
  if (!recordId || !data || opened.current?.start !== start || opened.current.recordId !== recordId)
    opened.current = undefined;
  if (recordId && !opened.current && data?.visits.some(v => v.id === recordId && workVisit(v)))
    opened.current = { start, recordId, week: data };
  const week = opened.current?.week ?? data;
  return {
    visits: !loaded ? undefined : week?.visits ?? null,
    layout: pending ?? saved?.layout ?? 'rows', saving: !!pending, ready: !!saved && !!data,
    choose: store.choose, refresh: () => resource.refresh(true),
    warning, outdated: failed && !!data,
    dismissWarning: store.dismissWarning,
  };
}
