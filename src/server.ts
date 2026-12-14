import { pino } from 'pino';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { StripeGateway } from './payments.js';

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL });
const db = createPool(config.DATABASE_URL);
await migrate(db);

const app = createApp({
  db,
  gateway: new StripeGateway(config.STRIPE_SECRET_KEY, config.STRIPE_WEBHOOK_SECRET, undefined, config.STRIPE_API_BASE),
  publicUrl: config.PUBLIC_URL,
  logger,
});

const server = app.listen(config.PORT, () => logger.info(`Listening on ${config.PUBLIC_URL}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    logger.info(`${signal} received, shutting down`);
    server.close(() => db.end().then(() => process.exit(0)));
  });
}
