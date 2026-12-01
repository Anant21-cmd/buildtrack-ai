/**
 * HTTP Security Headers (zero-dependency Helmet equivalent tailored for React + OAuth popups + Leaflet).
 */
function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-XSS-Protection', '0');
  // Allow Google Sign-In popup communication while keeping cross-origin isolation where possible
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(self)');

  if (process.env.NODE_ENV === 'production' && (req.secure || req.headers['x-forwarded-proto'] === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}

/**
 * Builds CORS options locking requests to configured frontend origins.
 */
function getCorsOptions() {
  const configured = (process.env.FRONTEND_URL || '')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const devOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'];
  const allowedOrigins = new Set(
    process.env.NODE_ENV === 'production' && configured.length > 0
      ? configured
      : [...devOrigins, ...configured]
  );

  return {
    origin(origin, callback) {
      // Allow same-origin / server-to-server requests with no Origin header
      if (!origin) return callback(null, true);
      const normalized = origin.replace(/\/+$/, '');
      if (allowedOrigins.has(normalized)) {
        return callback(null, true);
      }
      const err = new Error(`CORS blocked origin: ${origin}`);
      err.statusCode = 403;
      return callback(err);
    },
    credentials: true
  };
}

/**
 * Lightweight in-memory fixed-window rate limiter keyed by client IP and route prefix.
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 100, message = 'Too many requests, please try again later.', keyPrefix = 'api' } = {}) {
  const store = new Map();

  // Periodically prune expired buckets so memory cannot grow unbounded under IP rotation
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store.entries()) {
      if (entry.resetAt <= now) {
        store.delete(key);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));
  if (typeof cleanupInterval.unref === 'function') {
    cleanupInterval.unref();
  }

  return function rateLimitMiddleware(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();
    let bucket = store.get(key);

    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 1, resetAt: now + windowMs };
      store.set(key, bucket);
      return next();
    }

    bucket.count += 1;
    if (bucket.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message
      });
    }

    return next();
  };
}

const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  keyPrefix: 'auth',
  message: 'Too many authentication attempts from this IP. Please try again in 15 minutes.'
});

const aiLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyPrefix: 'ai',
  message: 'AI Agent rate limit reached. Please wait a few minutes.'
});

const apiLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 500,
  keyPrefix: 'api',
  message: 'Too many API requests from this IP. Please slow down.'
});

module.exports = {
  securityHeaders,
  getCorsOptions,
  createRateLimiter,
  authLimiter,
  aiLimiter,
  apiLimiter
};
