const http = require('http');
const https = require('https');
const axios = require('axios');

/**
 * Shared Axios client with HTTP/HTTPS Keep-Alive connection pooling.
 *
 * IMPORTANT: When an outbound HTTP/HTTPS proxy is configured via environment
 * variables (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY), attaching custom raw
 * `http.Agent` / `https.Agent` instances breaks Axios proxy tunneling and causes
 * 100% timeouts. In proxy environments we let Axios manage proxy connections
 * natively; on direct networks we enable Keep-Alive pooling.
 */
const hasEnvProxy = Boolean(
  process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
);

const httpAgent = hasEnvProxy
  ? undefined
  : new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 15000,
      maxSockets: 24,
      maxFreeSockets: 8,
    });

const httpsAgent = hasEnvProxy
  ? undefined
  : new https.Agent({
      keepAlive: true,
      keepAliveMsecs: 15000,
      maxSockets: 24,
      maxFreeSockets: 8,
    });

const httpClient = axios.create({
  ...(httpAgent ? { httpAgent } : {}),
  ...(httpsAgent ? { httpsAgent } : {}),
  maxRedirects: 5,
});

/**
 * Executes an HTTP request function with 1 automatic retry on transient
 * upstream/proxy errors (HTTP 502/503/504 or ECONNRESET/ETIMEDOUT).
 */
async function requestWithRetry(fn, { retries = 1, delayMs = 350 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fn();
      if (
        res &&
        [502, 503, 504].includes(res.status) &&
        attempt < retries
      ) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      const transient =
        ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(err?.code) ||
        /socket hang up|stream has been aborted/i.test(err?.message || '');
      if (transient && attempt < retries) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

module.exports = {
  httpClient,
  httpAgent,
  httpsAgent,
  hasEnvProxy,
  requestWithRetry,
};
