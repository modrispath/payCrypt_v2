import * as Sentry from "@sentry/node";
import RateLimitService from "../services/RateLimitService.js";
import AuditLog from "../models/AuditLog.js";
import User from "../models/User.js";
import logger from "../utils/logger.js";

/**
 * IP Whitelist from environment
 */
/**
 * Rate Limiter Middleware Factory
 * @param {Object} options
 * @param {string} options.endpointName - Name for namespacing (e.g., 'login', 'transaction')
 * @param {number} options.windowMs - Refill window in ms (e.g., 60 * 60 * 1000 for hour)
 * @param {number} options.max - Capacity (max tokens)
 * @param {string} options.keyPrefix - Prefix for Redis keys
 * @param {number} [options.retryAfterSeconds] - Retry-After sent with the
 *   fail-closed 503 when Redis is unavailable (default 60)
 */
export const RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_SECONDS = 60;

export const rateLimit = (options = {}) => {
  const {
    endpointName = "api",
    windowMs = 60 * 60 * 1000,
    max = 1000,
    keyPrefix = "ratelimit",
    retryAfterSeconds = RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_SECONDS
  } = options;

  // A misconfigured retry hint must not turn the 503 into a tight retry
  // loop (0/negative) or a nonsensical header (NaN/Infinity).
  const unavailableRetryAfter =
    Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_SECONDS;

  return async (req, res, next) => {
    // 1. IP Whitelist bypass
    const ipWhitelist = (process.env.IP_WHITELIST || "").split(",").map(ip => ip.trim()).filter(Boolean);
    if (ipWhitelist.includes(req.ip)) {
      return next();
    }

    // 2. Identify user or IP
    const identifier = req.user?.id ? `user:${req.user.id}` : `ip:${req.ip}`;
    const redisKey = `${keyPrefix}:${endpointName}:${identifier}`;

    // 3. Determine limits based on tier
    let capacity = max;
    let refillRatePerMs = max / windowMs;

    if (req.user?.id) {
      try {
        const user = await User.findById(req.user.id);
        const tierLimits = RateLimitService.getTierLimits(user?.tier || "FREE", endpointName);
        capacity = tierLimits.capacity;
        refillRatePerMs = tierLimits.refillRatePerMs;
      } catch (err) {
        console.error("[RateLimiter] Failed to fetch user tier, using defaults:", err);
      }
    }

    // 4. Consume token. RateLimitService.consume() reports a Redis failure
    // as { error } rather than throwing, but treat a throw the same way so
    // no failure mode of the limiter can silently disable it.
    let consumeResult;
    try {
      consumeResult = await RateLimitService.consume(
        redisKey,
        capacity,
        refillRatePerMs
      );
    } catch (err) {
      consumeResult = { allowed: false, remaining: 0, error: err };
    }
    const { allowed, remaining, error } = consumeResult;

    // Redis is unreachable — fail closed. Allowing the request here would
    // turn a Redis outage into a complete rate-limit bypass on payment
    // and auth endpoints, so reject with 503 + Retry-After instead of
    // calling next(). The internal error is logged, not leaked to clients.
    // (Explicitly whitelisted IPs above are unaffected: that bypass is an
    // operator decision, not an outage fallback.)
    if (error) {
      logger.error(
        `[RateLimiter] Redis unavailable, rejecting request for ${redisKey}`,
        { endpointName, error }
      );
      res.setHeader("Retry-After", unavailableRetryAfter);
      res.setHeader("X-RateLimit-Limit", String(Math.floor(capacity)));
      res.setHeader("X-RateLimit-Remaining", 0);
      return res.status(503).json({
        error: "Service unavailable",
        message: "Rate limiting is temporarily unavailable. Please try again later.",
        retryAfter: unavailableRetryAfter
      });
    }

    // 5. Set Headers
    res.setHeader("X-RateLimit-Limit", String(Math.floor(capacity)));
    res.setHeader("X-RateLimit-Remaining", remaining);

    // Calculate reset time (when bucket will be full)
    const resetTime = Math.ceil(Date.now() / 1000 + (capacity - remaining) / (refillRatePerMs * 1000));
    res.setHeader("X-RateLimit-Reset", resetTime);

    if (!allowed) {
      // 6. Log Violation
      await AuditLog.create({
        userId: req.user?.id || null,
        action: "rate_limit_exceeded",
        resource: endpointName,
        endpoint: req.originalUrl,
        ipAddress: req.ip,
        details: { remaining, capacity, limitType: endpointName },
        statusCode: 429
      });

      Sentry.captureMessage(`Rate limit exceeded for ${endpointName}`, {
        level: "warning",
        tags: { endpointName, ip: req.ip },
        extra: { endpoint: req.originalUrl, identifier, capacity },
      });

      const retryAfter = Math.ceil(1 / (refillRatePerMs * 1000)); // Time to get 1 token
      res.setHeader("Retry-After", retryAfter);
      return res.status(429).json({
        error: "Too many requests",
        message: `Rate limit for ${endpointName} exceeded. Please try again later.`,
        retryAfter
      });
    }

    next();
  };
};

export const AUTH_RATE_LIMITS = {
  login: { endpointName: "login", windowMs: 15 * 60 * 1000, max: 5 },
  register: { endpointName: "register", windowMs: 60 * 60 * 1000, max: 5 },
  forgotPassword: { endpointName: "forgot-password", windowMs: 60 * 60 * 1000, max: 3 },
  resetPassword: { endpointName: "reset-password", windowMs: 60 * 60 * 1000, max: 3 },
  twoFactorVerify: { endpointName: "2fa-verify", windowMs: 15 * 60 * 1000, max: 5 },
};

export const strictAuthRateLimit = (preset) => {
  const config = AUTH_RATE_LIMITS[preset];
  if (!config) {
    throw new Error(`Unknown strictAuthRateLimit preset: ${preset}`);
  }
  return rateLimit(config);
};

export default rateLimit;
