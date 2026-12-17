import type { Draft } from './mechanic-vehicle';
import type { Profile } from './workspace-types';

const key = 'garage:mechanic-handoff';
type Notes = Record<string, Draft>;

// One tab and one verified mechanic. Never store orders, task lists, names,
// financial data or a command to send. A restored note always needs review.
export function readHandoffDrafts(profileId: string): Notes {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (saved?.profileId !== profileId || !Array.isArray(saved.notes)) return {};
    const drafts: Notes = {};
    for (const row of saved.notes) {
      if (typeof row?.orderId === 'string' && /^[a-z0-9-]{1,100}$/i.test(row.orderId) &&
        Number.isSafeInteger(row.version) && typeof row.note === 'string' && row.note.length <= 2000) {
        drafts[row.orderId] = { note: row.note, version: row.version, restored: true };
      }
    }
    return drafts;
  } catch { return {}; }
}

export function storeHandoffDrafts(profileId: string, drafts: Notes) {
  try {
    const notes = Object.entries(drafts).filter(([, draft]) => draft.note.trim())
      .map(([orderId, { version, note }]) => ({ orderId, version, note }));
    if (notes.length) sessionStorage.setItem(key, JSON.stringify({ profileId, notes }));
    else sessionStorage.removeItem(key);
    return true;
  } catch { return false; }
}

export function clearOtherHandoffDrafts(profile?: Profile) {
  try {
    const raw = sessionStorage.getItem(key);
    if (raw && (profile?.role !== 'mechanic' || JSON.parse(raw)?.profileId !== profile.id)) sessionStorage.removeItem(key);
  } catch { /* Storage is optional in private browsing. */ }
}
