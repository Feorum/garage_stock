// Pipe-only transport to the disposable SQL fixture. Never call the network.
import { createInterface } from 'node:readline';
import { createPullHandler } from '../supabase/functions/pull-manager-sheets/handler.ts';
import { createHandler } from '../supabase/functions/manager-orders/handler.ts';

const input = createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await lines.next()).value);
const send = value => console.log(JSON.stringify(value));
const { source, body, minute, webhook } = await receive();
const clock = Date.now();
Date.now = () => clock + minute * 60_001;
const dependencies = {
  supabaseUrl: 'https://database.invalid', serviceRoleKey: 'fixture', schedulerSecret: 's'.repeat(40),
  fetchImpl: async (url, options) => {
    const rpc = /^https:\/\/database\.invalid\/rest\/v1\/rpc\/(garage_[a-z_]+)$/.exec(url);
    if (!rpc) throw new Error('Unexpected URL');
    send({ rpc: rpc[1], args: JSON.parse(options.body) });
    const { data, status } = await receive();
    return Response.json(data, { status });
  },
};
const handler = webhook ? createHandler(dependencies) : createPullHandler(dependencies);
const path = webhook ? 'manager-orders' : 'pull-manager-sheets/source';
const response = await handler(new Request('https://edge.invalid/' + path, {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + source + '.' + 'g'.repeat(40), 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}));
send({ status: response.status, result: await response.json() });
input.close();
