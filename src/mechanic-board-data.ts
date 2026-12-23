import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { changeKey, type Change, type ChangeState } from './mechanic-board-model';
import { useMechanicData } from './mechanic-data';
import { useResource } from './workspace-resource';
import { uncertainWrite } from './workspace-rpc';
import type { WrappingStage } from './shift-model';
import type { Client } from './workspace-types';

export function useBoardOrders(week?: string, visitId?: string) {
  const store = useMechanicData();
  const source = useMemo(() => week ? store.orderList(week, visitId) : store.orders, [store, week, visitId]);
  useLayoutEffect(() => week ? store.showVisit(source) : undefined, [store, week, source]);
  const { data: orders, failed } = useResource(source);
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return {
    orders, online, refresh: () => source.refresh(true),
    error: failed ? 'Не удалось обновить заказы. Проверьте подключение.' : '',
    latest: () => source.get().failed ? null : source.get().data,
  };
}

export type BoardChanges = ReturnType<typeof useBoardChanges>;

// Keep pending writes and their replay ids for the signed-in mechanic, even
// while the calendar, another visit or the payout screen is in front.
export function useBoardChanges(client: Client) {
  const [changes, setChanges] = useState<Record<string, ChangeState>>({});
  const store = useMechanicData();
  const current = useRef(changes);
  const mounted = useRef(true);
  const savingTasks = useRef(new Map<string, { orderId: string; result: Promise<boolean> }>());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function update(key: string, value?: ChangeState) {
    const next = { ...current.current };
    if (value) next[key] = value;
    else delete next[key];
    current.current = next;
    if (mounted.current) setChanges(next);
  }

  function write(change: Change) {
    const order = { p_order_id: change.orderId, p_request_id: change.requestId };
    switch (change.action) {
      case 'submit':
        return client.rpc('garage_submit_work', { ...order, p_expected_version: change.version, p_note: change.note });
      case 'stage':
        return client.rpc('garage_set_wrapping_stage', {
          ...order, p_stage: change.stage, p_task_id: change.taskId ?? null, p_checked: change.checked,
        });
      case 'comment':
        return client.rpc('garage_comment_order', { ...order, p_note: change.note });
      case 'check':
      case 'uncheck':
        return client.rpc(change.action === 'check' ? 'garage_check_work' : 'garage_uncheck_work', {
          p_task_id: change.taskId,
          p_request_id: change.requestId,
          ...(change.action === 'uncheck' ? { p_expected_version: change.version } : {}),
        });
    }
  }

  async function execute(change: Change, retry = false) {
    const key = changeKey(change);
    if (!navigator.onLine || current.current[key]?.status === 'pending') return false;
    if (current.current[key]?.status === 'unknown' && !retry) return false;
    const conflict = Object.entries(current.current).some(
      ([otherKey, state]) =>
        otherKey !== key &&
        state.change.orderId === change.orderId &&
        state.status !== 'rejected' &&
        change.action !== 'comment' && state.change.action !== 'comment' &&
        (change.action === 'submit' || state.change.action === 'submit'),
    );
    if (conflict) return false;
    update(key, { change, status: 'pending' });
    let accepted = false;
    try {
      const result = await write(change);
      if (result.error) throw { ...result.error, status: result.status };
      const receipt = result.data;
      if (receipt?.order_id !== change.orderId) throw new Error('Unconfirmed work action');
      if (change.action === 'comment') {
        if (!receipt.id || typeof receipt.author !== 'string' || typeof receipt.created_at !== 'string' ||
            typeof receipt.note !== 'string') throw new Error('Unconfirmed comment');
      } else {
        const confirmed = Number.isSafeInteger(receipt.version) && (
          change.action === 'submit' ? receipt.state === 'review' && receipt.version > change.version
            : change.action === 'stage' ? receipt.stage === change.stage && receipt.checked === change.checked
              : receipt.task_id === change.taskId
        );
        if (!confirmed) throw new Error('Unconfirmed work action');
      }
      accepted = true;
      if (mounted.current && navigator.onLine) await store.refresh(true, change.action === 'submit');
      update(key);
    } catch (cause) {
      const error = cause as { code?: string; message?: string; status?: number };
      const unknown = uncertainWrite(error);
      let message = 'Не удалось сохранить изменение. Обновите заказы и повторите попытку.';
      if (unknown) message = 'Ответ не получен. Проверьте отправку.';
      else if (error.code === '40001') message = 'Заказ изменился. Проверьте обновлённые работы.';
      else if (error.code === '42501') message = 'Это действие больше недоступно.';
      else if (/without financial information/i.test(error.message || ''))
        message = 'Укажите в комментарии только сведения о работе.';
      update(key, { change, status: unknown ? 'unknown' : 'rejected', message });
      if (mounted.current && navigator.onLine) await store.refresh(true, change.action === 'submit');
    }
    return accepted;
  }

  function changeWork(change: Change, retry = false) {
    if (change.action !== 'check' && change.action !== 'uncheck') return execute(change, retry);
    const key = change.taskId;
    if (savingTasks.current.has(key)) return Promise.resolve(false);
    const result = execute(change, retry).finally(() => savingTasks.current.delete(key));
    savingTasks.current.set(key, { orderId: change.orderId, result });
    return result;
  }

  async function settleWork(orderId: string) {
    const work = [...savingTasks.current.values()].filter(item => item.orderId === orderId);
    if (!(await Promise.all(work.map(item => item.result))).every(Boolean)) return false;
    return !Object.values(current.current).some(item => item.change.orderId === orderId && item.change.action !== 'comment' && item.status === 'unknown');
  }

  return {
    changes,
    check: (orderId: string, taskId: string) =>
      changeWork({ action: 'check', orderId, taskId, requestId: crypto.randomUUID() }),
    uncheck: (orderId: string, taskId: string, version: number) =>
      changeWork({ action: 'uncheck', orderId, taskId, version, requestId: crypto.randomUUID() }),
    stage: (orderId: string, stage: WrappingStage, checked: boolean, taskId?: string) =>
      execute({ action: 'stage', orderId, taskId, stage, checked, requestId: crypto.randomUUID() }),
    comment: (orderId: string, note: string) =>
      execute({ action: 'comment', orderId, note: note.trim(), requestId: crypto.randomUUID() }),
    hasPendingWork: (orderId: string) => [...savingTasks.current.values()].some(item => item.orderId === orderId),
    settleWork,
    submit: (orderId: string, version: number, note: string) =>
      execute({ action: 'submit', orderId, version, note: note.trim(), requestId: crypto.randomUUID() }),
    retry: (state: ChangeState) => changeWork(state.change, true),
    dismiss: (key: string) => {
      if (current.current[key]?.status === 'rejected') update(key);
    },
  };
}
