import { config } from './config.js';
import { createApp } from './app.js';
import { log } from './logger.js';

createApp().listen(config.port, () => log.info('server started', {
  port: config.port, shop: config.shopify.shopDomain, apiVersion: config.shopify.apiVersion,
  auth: config.shopify.staticAccessToken ? 'static token' : 'client credentials',
}));
