import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { isOwnerOrderDetail, resolveRoute } from './navigation.js';
import { menuEntry, type MenuEntry } from './owner-menu-route';
import { mayLeaveOwnerOrderDraft } from './owner-order-draft-guard';
import type { Navigate, Profile } from './workspace-types';

interface DrawerEntry {
  session: string;
  origin: string;
  depth: number;
  menu?: MenuEntry | null;
}

export function useWorkspaceRoute(role: Profile['role']) {
  function currentHash() {
    const hash = location.hash;
    if (role === 'admin' && /^#(?:orders\/tools|shift\/attention)(?:\?|$)/.test(hash)) {
      const journal = hash.replace(/^#[^?]+/, '#orders');
      history.replaceState(null, '', journal);
      return journal;
    }
    return hash;
  }
  // Two entries can have the same URL (for example #pay and the copy opened
  // from Finance). A new entry must still trigger a render on popstate.
  const [{ hash }, setLocation] = useState(() => ({ hash: currentHash() }));
  const current = useRef(hash);
  const savedFromEditor = useRef('');
  const [session] = useState(() => crypto.randomUUID());
  const [initialMenu] = useState(() => role === 'admin' ? menuEntry(hash, hash, session) : null);
  const menu = useRef<MenuEntry | null>(initialMenu);
  const entry = useRef<DrawerEntry>({ session, origin: '#orders', depth: 0 });
  const closing = useRef<'drawer' | 'menu' | 'parent' | null>(null);
  const positions = useRef(new Map<string, number>());
  const allowedNext = useRef<string>();

  const navigate: Navigate = (section, recordId, replace = false) => {
    const prior = resolveRoute(role, current.current);
    if (role === 'mechanic' && prior.id === 'calendar' && prior.record && section === 'calendar' && !recordId) {
      // Only pop an entry created by this workspace, never an external referrer.
      if (history.state?.garageCalendar === session) history.back();
      else location.replace('#calendar');
      return;
    }
    const query = role === 'mechanic' && prior.query ? '?' + prior.query : '';
    const next = '#' + section + (recordId ? '/' + encodeURIComponent(recordId) : '') + query;
    if (role === 'admin' && current.current !== next && isOwnerOrderDetail(prior.id, prior.record)) {
      if (!mayLeaveOwnerOrderDraft()) return;
      allowedNext.current = next;
    }
    if (role === 'admin' && prior.id === 'orders' && ['new', 'custom-new'].includes(prior.record || '')
        && isOwnerOrderDetail(section, recordId)) savedFromEditor.current = next;
    if (replace) location.replace(next);
    else {
      location.hash = next;
      if (role === 'mechanic' && prior.id === 'calendar' && !prior.record && section.startsWith('calendar/') && recordId)
        history.replaceState({ ...history.state, garageCalendar: session }, '');
    }
  };

  // A direct link has no underlying history entry. Replace the URL and its
  // state together: WebKit can keep the previous menu on location.replace().
  function replaceOverlay(hash: string, nextMenu: MenuEntry | null = null) {
    history.replaceState({ garageWorkspace: session, garageMenu: nextMenu }, '', hash);
    menu.current = nextMenu;
    closing.current = null;
    current.current = hash;
    setLocation({ hash });
  }

  // The navigation controls are already clickable on first paint. Install
  // the history listeners before an immediate click can change the address.
  useLayoutEffect(() => {
    function saveMenuState() {
      history.replaceState({ ...history.state, garageWorkspace: session, garageMenu: menu.current }, '');
    }
    function readHash(event: Event) {
      const from = current.current;
      const next = currentHash();
      const leaving = resolveRoute(role, from);
      if (role === 'admin' && from !== next && isOwnerOrderDetail(leaving.id, leaving.record)
        && closing.current !== 'drawer' && allowedNext.current !== next && !mayLeaveOwnerOrderDraft()) {
        // A browser Back has already moved the history pointer. Recreate this
        // editor entry so Cancel leaves the draft and its original exit intact.
        history.pushState({ garageWorkspace: session, garageDrawer: entry.current }, '', from);
        return;
      }
      allowedNext.current = undefined;
      const workspacePop = role === 'admin' && event.type === 'popstate' && history.state?.garageWorkspace === session;
      const active = menu.current;
      // Only a direct menu starts at depth zero. Close replaces its root with
      // Today. After Forward, the menu arrow can restore that root again.
      if (workspacePop && active && active.depth === active.path.length) {
        if (closing.current === 'menu' && history.state.garageMenu?.depth === 0) {
          return replaceOverlay(active.origin);
        }
        if (closing.current === 'parent' && active.depth === 1 && next === active.origin && !history.state.garageMenu) {
          const root = '#' + active.path[0];
          return replaceOverlay(root, menuEntry(root, root, session));
        }
      }
      if (from === next) {
        if (workspacePop) {
          menu.current = history.state.garageMenu ?? null;
          closing.current = null;
          setLocation({ hash: next });
        }
        return;
      }
      positions.current.set(from, window.scrollY);
      const target = resolveRoute(role, next);
      if (role === 'admin' && isOwnerOrderDetail(target.id, target.record)) {
        const saved = history.state?.garageDrawer as DrawerEntry | undefined;
        if (saved?.session === session) {
          // Back and Forward revisit the same history entry, including nested editors.
          entry.current = saved;
        } else {
          const prior = resolveRoute(role, from);
          if (isOwnerOrderDetail(prior.id, prior.record)) {
            const previous = entry.current;
            entry.current = { ...previous, depth: previous.depth > 0 ? previous.depth + 1 : 0 };
          } else if (savedFromEditor.current === next) {
            // After a save, Close returns to the journal. Lookup links keep the draft as their origin.
            entry.current = { session, origin: '#orders', depth: 0 };
          } else {
            entry.current = { session, origin: from, depth: 1, menu: menu.current };
          }
          history.replaceState({ ...history.state, garageDrawer: entry.current }, '');
        }
        menu.current = entry.current.menu ?? null;
      } else if (role === 'admin') {
        // A previously visited standalone tool is not a new drill-down.
        menu.current = history.state?.garageWorkspace === session
          ? history.state.garageMenu ?? null : menuEntry(next, from, session, menu.current);
        saveMenuState();
      }
      savedFromEditor.current = '';
      closing.current = null;
      current.current = next;
      setLocation({ hash: next });
    }
    if (role === 'admin') saveMenuState();
    window.addEventListener('hashchange', readHash);
    window.addEventListener('popstate', readHash);
    return () => {
      window.removeEventListener('hashchange', readHash);
      window.removeEventListener('popstate', readHash);
    };
  }, [role, session]);

  function dismiss() {
    if (closing.current) return;
    if (role === 'admin' && !mayLeaveOwnerOrderDraft()) return;
    if (entry.current.depth) {
      closing.current = 'drawer';
      history.go(-entry.current.depth);
      return;
    }
    // A direct link, a reload, or a freshly created order has no list to pop to.
    replaceOverlay('#orders');
  }
  function dismissMenu(oneLevel = false) {
    const active = menu.current;
    if (!active || closing.current) return;
    if (oneLevel && !active.path.length) {
      // A deep link into Settings has no menu entry below it.
      replaceOverlay('#settings', { ...active, hash: '#settings' });
    } else if (active.depth > 0) {
      closing.current = oneLevel ? 'parent' : 'menu';
      history.go(oneLevel ? -1 : -active.depth);
    } else {
      replaceOverlay(active.origin);
    }
  }
  return { hash, origin: entry.current.origin, positions: positions.current, navigate, dismiss, menu: menu.current, dismissMenu };
}
