import { useLayoutEffect, useRef } from 'preact/hooks';

interface DraftState { dirty: boolean; saving: boolean }
const active = new Set<{ current: DraftState }>();
let leaveApproved = false;

export function mayLeaveOwnerOrderDraft() {
  if (leaveApproved) return true;
  const states = [...active].map(draft => draft.current);
  if (states.some(state => state.saving)) return false;
  if (!states.some(state => state.dirty)) return true;
  if (!window.confirm('В заказе есть несохранённые изменения. Выйти без сохранения?')) return false;
  leaveApproved = true;
  setTimeout(() => { leaveApproved = false; }, 0);
  return true;
}

export function useOwnerOrderDraftGuard(dirty: boolean, saving: boolean) {
  const state = useRef({ dirty, saving });
  state.current = { dirty, saving };
  useLayoutEffect(() => {
    active.add(state);
    const warn = (event: BeforeUnloadEvent) => {
      if (!state.current.dirty && !state.current.saving) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => { active.delete(state); window.removeEventListener('beforeunload', warn); };
  }, []);
  return () => { state.current = { dirty: false, saving: false }; };
}
