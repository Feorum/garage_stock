import { useCallback, useEffect, useState } from 'preact/hooks';
import { subscribeBoardUpdates } from './board-updates';
import { statementByVisit, type PersonalStatement } from './my-earnings-model';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

type Snapshot = {
  client: Client;
  profileId: string;
  visits: ReturnType<typeof statementByVisit> | null;
  failed: boolean;
};

export function usePersonalStatement(client: Client, profileId: string, enabled = true) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [retry, setRetry] = useState(0);
  const refresh = useCallback(() => setRetry(n => n + 1), []);

  useEffect(() => {
    if (!enabled) {
      setSnapshot(null);
      return;
    }
    const ctl = new AbortController();
    readRpc<PersonalStatement>(client, 'garage_my_statement', {}, ctl.signal).then(data => {
      if (ctl.signal.aborted) return;
      setSnapshot({ client, profileId, visits: statementByVisit(data), failed: false });
    }).catch(() => {
      if (ctl.signal.aborted) return;
      setSnapshot({ client, profileId, visits: null, failed: true });
    });
    return () => ctl.abort();
  }, [client, profileId, enabled, retry]);

  useEffect(() => {
    if (!enabled) return;
    const onSignal = () => { if (!document.hidden) refresh(); };
    const stop = subscribeBoardUpdates(client, profileId, onSignal, undefined, 'personal-pay', false);
    window.addEventListener('focus', onSignal);
    window.addEventListener('online', onSignal);
    return () => {
      stop();
      window.removeEventListener('focus', onSignal);
      window.removeEventListener('online', onSignal);
    };
  }, [client, profileId, enabled, refresh]);

  const current = enabled && snapshot?.client === client && snapshot.profileId === profileId ? snapshot : null;
  return { visits: current?.visits ?? null, failed: current?.failed ?? false, refresh };
}
