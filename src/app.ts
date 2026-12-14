import express, { type ErrorRequestHandler } from 'express';
import { pino, type Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';
import type { PaymentGateway } from './payments.js';
import { checkoutRouter } from './routes/checkout.js';
import { webhookRouter } from './routes/webhooks.js';

export interface AppDeps {
  db: Db;
  gateway: PaymentGateway;
  publicUrl: string;
  logger?: Logger;
}

export function createApp({ db, gateway, publicUrl, logger = pino({ level: 'silent' }) }: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/health' } }));

  // Webhooks need the raw body for signature checks, so they are mounted before express.json().
  app.use('/webhooks', webhookRouter(db, gateway, logger));

  app.use(express.json({ limit: '100kb' }));
  app.get('/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  });
  app.use('/api', checkoutRouter(db, gateway, publicUrl));
  app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));

  const onError: ErrorRequestHandler = (err, req, res, _next) => {
    req.log.error({ err }, 'unhandled error');
    res.status(500).json({ error: 'Something went wrong' });
  };
  app.use(onError);
  return app;
}
