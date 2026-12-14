import { startRelay } from './server.js';

const port = Number(process.env['PORT'] ?? 3001);
const relay = await startRelay({ port, host: process.env['HOST'] ?? '0.0.0.0', log: (m) => console.log(`[server] ${m}`) });
console.log(`[server] listening on :${relay.port}`);

const shutdown = (): void => void relay.close().then(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
