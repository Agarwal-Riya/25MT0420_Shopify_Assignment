import { config } from './config.js';
import { createApp } from './app.js';
import { startWorker } from './processing/worker.js';
import { log } from './logger.js';

createApp().listen(config.port, () => {
  log.info('master logs started', { port: config.port, apiVersion: config.shopify.apiVersion, publicUrl: config.publicUrl || null });
  startWorker();
});
process.on('unhandledRejection', (err) => log.error('unhandled rejection', { error: err?.message }));
