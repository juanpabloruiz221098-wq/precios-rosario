const zlib = require('zlib');

function tryRequire(name) {
  try {
    return require(name);
  } catch (_err) {
    return null;
  }
}

const helmetPkg = tryRequire('helmet');
const compressionPkg = tryRequire('compression');
const rateLimitPkg = tryRequire('express-rate-limit');

/**
 * Security HTTP headers middleware (uses `helmet` if installed, or equivalent built-in headers).
 */
function securityHeadersMiddleware() {
  if (helmetPkg) {
    return helmetPkg({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    });
  }
  return (_req, res, next) => {
    res.removeHeader('X-Powered-By');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    next();
  };
}

/**
 * Response compression middleware (uses `compression` if installed, or Node native `zlib.gzip`).
 * Always skips SSE (`text/event-stream`) so streaming chunks flush immediately.
 */
function responseCompressionMiddleware() {
  if (compressionPkg) {
    return compressionPkg({
      filter: (req, res) => {
        if (req.headers['x-no-compression']) return false;
        if (req.path && req.path.includes('/stream')) return false;
        const ct = String(res.getHeader('Content-Type') || '');
        if (ct.includes('text/event-stream')) return false;
        return compressionPkg.filter(req, res);
      },
    });
  }

  return (req, res, next) => {
    const accept = String(req.headers['accept-encoding'] || '');
    if (
      !accept.includes('gzip') ||
      req.headers['x-no-compression'] ||
      (req.path && req.path.includes('/stream'))
    ) {
      return next();
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const payload = Buffer.from(JSON.stringify(body), 'utf8');
      if (payload.length < 1024) {
        return originalJson(body);
      }
      zlib.gzip(payload, (err, compressed) => {
        if (err) return originalJson(body);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', compressed.length);
        res.end(compressed);
      });
      return res;
    };

    return next();
  };
}

/**
 * Per-IP rate limiter middleware (uses `express-rate-limit` if installed, or clean built-in window).
 */
function createRateLimiter({ windowMs = 60 * 1000, max = 30, message = 'Demasiadas solicitudes. Esperá unos segundos.' } = {}) {
  if (rateLimitPkg) {
    const factory = typeof rateLimitPkg === 'function' ? rateLimitPkg : rateLimitPkg.rateLimit;
    if (typeof factory === 'function') {
      return factory({
        windowMs,
        max,
        standardHeaders: true,
        legacyHeaders: false,
        message: { error: message },
      });
    }
  }

  const hits = new Map();
  // Periodic cleanup to avoid unbounded memory growth
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now >= entry.resetAt) hits.delete(key);
    }
  }, Math.max(windowMs, 60 * 1000));
  if (cleanupTimer.unref) cleanupTimer.unref();

  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'local';
    const now = Date.now();
    let entry = hits.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count += 1;

    const remaining = Math.max(0, max - entry.count);
    const resetSec = Math.ceil((entry.resetAt - now) / 1000);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSec));

    if (entry.count > max) {
      return res.status(429).json({ error: message });
    }
    return next();
  };
}

module.exports = {
  securityHeadersMiddleware,
  responseCompressionMiddleware,
  createRateLimiter,
  usingPackages: {
    helmet: Boolean(helmetPkg),
    compression: Boolean(compressionPkg),
    expressRateLimit: Boolean(rateLimitPkg),
  },
};
