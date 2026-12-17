import { financialTools, settingsTools } from './navigation.js';

export interface MenuEntry {
  session: string;
  hash: string;
  origin: string;
  path: string[];
  depth: number;
}

const roots = new Set(['finance', 'settings', 'more']);
export const menuPage = (hash: string) => hash.replace(/^#/, '').split('?')[0];

/** Store only route names in history. Notes, form inputs and amounts stay in the mounted workspace. */
export function menuEntry(hash: string, origin: string, session: string, parent?: MenuEntry | null): MenuEntry | null {
  const page = menuPage(hash);
  const previous = parent ? menuPage(parent.hash) : '';
  const child = previous === 'finance' && financialTools.some(t => t.id === page)
    || previous === 'settings' && settingsTools.some(t => t.id === page)
    || previous === 'more' && page === 'settings';
  if (child && parent) {
    return { ...parent, hash, path: [...parent.path, previous], depth: parent.depth + 1 };
  }
  const nested = page === 'settings/account' || page === 'settings/views';
  if (!roots.has(page) && !nested) return null;
  return { session, hash, origin: hash === origin ? '#today' : origin,
    path: [], depth: hash === origin ? 0 : 1 };
}
