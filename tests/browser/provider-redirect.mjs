// TEST ONLY, preloaded into the app by the harness (HARNESS_PROVIDERS=on): sends the calls to
// Asaas, Mercado Pago, Brevo and the push service to the local fakes, and refuses any other outside address.
import { createRequire } from 'node:module';

const LOCAL = 'http://127.0.0.1:3213';
const fakes = { 'api-sandbox.asaas.com': '/asaas', 'api.mercadopago.com': '/mercadopago', 'api.brevo.com': '/brevo', 'fcm.googleapis.com': '/push' };
const isLocal = host => ['127.0.0.1', 'localhost', '[::1]'].includes(host);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (fakes[url.hostname]) return realFetch(`${LOCAL}${fakes[url.hostname]}${url.pathname}${url.search}`, init);
  if (isLocal(url.hostname)) return realFetch(input, init);
  return Promise.reject(new Error(`TEST: outside address blocked (${url.hostname})`));
};

// web-push talks through node:https instead of fetch.
const require = createRequire(import.meta.url); const https = require('node:https'); const http = require('node:http');
https.request = (options, callback) => {
  const host = options.hostname ?? options.host;
  if (!fakes[host]) throw new Error(`TEST: outside address blocked (${host})`);
  return http.request({ method: options.method, headers: options.headers, timeout: options.timeout, hostname: '127.0.0.1', port: 3213, path: `${fakes[host]}${options.path}` }, callback);
};
