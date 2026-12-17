import { after } from 'node:test';
import { createServer } from 'vite';

// Use the application's extensionless imports in Node without starting an HTTP server.
export const vite = await createServer({
  configFile: false, appType: 'custom',
  server: { middlewareMode: true, watch: null, ws: false },
  optimizeDeps: { noDiscovery: true, include: [] },
});
after(() => vite.close());
