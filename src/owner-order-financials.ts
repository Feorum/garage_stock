import { useEffect, useRef, useState } from 'preact/hooks';
import type { Money, OwnerOrder } from './owner-model';
import { accessDenied } from './workspace-resource';
import type { GarageClient } from './shift-model';

export function useOrderFinancials(client: GarageClient, order: OwnerOrder) {
  const [price, setPrice] = useState<Money | null>(null);
  const [failure, setFailure] = useState<'denied' | 'temporary' | null>(null);
  const epoch = useRef(0);

  async function financials() {
    const at = ++epoch.current;
    try {
      const reply = await client.rpc('garage_order_financials', { p_order_id: order.id });
      if (accessDenied(reply)) throw reply;
      if (reply.error) throw reply.error;
      if (!reply.data) throw new Error('Empty order financials');
      const data = reply.data as Money;
      if (at === epoch.current) { setPrice(data); setFailure(null); }
      return data;
    } catch (error) {
      if (at === epoch.current) {
        const denied = accessDenied(error);
        if (denied) setPrice(null);
        setFailure(denied ? 'denied' : 'temporary');
      }
      throw error;
    }
  }

  useEffect(() => {
    void financials().catch(() => {});
    return () => { epoch.current++; };
  }, [client, order]);

  return { price, priceError: failure !== null, priceDenied: failure === 'denied', financials };
}
