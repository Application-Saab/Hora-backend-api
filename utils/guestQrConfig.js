// Guest QR settings: all values come from .env (no defaults); see .env.example for the list.

const STRING_KEYS = [
  "GUEST_QR_BASE_URL",
  "CAPSULE_SHARE_BASE_URL",
  "GUEST_QR_TEMPLATE",
  "GUEST_QR_TIMEZONE",
  "GUEST_QR_CRON_SCHEDULE",
  "GUEST_QR_PHONE_REGEX",
  "GUEST_QR_PHONE_DIAL_CODE",
  "FAST2SMS_API_KEY",
  "ACCESS_TOKEN_SECRET",
];
const INT_KEYS = [
  "GUEST_QR_ORDER_TYPE",
  "GUEST_QR_ORDER_ID_OFFSET",
  "GUEST_QR_BEFORE_MIN",
  "GUEST_QR_ACTIVE_MIN",
  "GUEST_QR_MAX_SUBSCRIBERS",
  "GUEST_QR_RATE_LIMIT_MAX",
  "GUEST_QR_RATE_LIMIT_WINDOW_MIN",
  "GUEST_QR_IMAGE_WIDTH",
  "GUEST_QR_IMAGE_CACHE_SECONDS",
  "GUEST_QR_PHONE_LENGTH",
  "GUEST_QR_VENUE_MAX_CHARS",
  "GUEST_QR_IMAGE_MARGIN",
];

const isInt = (v) => v !== undefined && v !== "" && Number.isInteger(Number(v)) && Number(v) >= 0;

const { OTP_RULES } = require("./guestQrOtp");

// Names of required variables that are missing or invalid.
const missingKeys = () => {
  const env = process.env;
  const bad = [];
  STRING_KEYS.forEach((k) => { if (!String(env[k] || "").trim()) bad.push(k); });
  INT_KEYS.forEach((k) => { if (!isInt(env[k])) bad.push(k); });
  const statuses = String(env.GUEST_QR_ORDER_STATUSES || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!statuses.length || statuses.some((x) => !isInt(x))) bad.push("GUEST_QR_ORDER_STATUSES");
  try { new RegExp(env.GUEST_QR_PHONE_REGEX || ""); } catch (e) { if (!bad.includes("GUEST_QR_PHONE_REGEX")) bad.push("GUEST_QR_PHONE_REGEX"); }
  if (!["L", "M", "Q", "H"].includes(String(env.GUEST_QR_IMAGE_ERROR_LEVEL || ""))) bad.push("GUEST_QR_IMAGE_ERROR_LEVEL");
  return bad;
};

class GuestQrConfigError extends Error {
  constructor(missing) {
    super(`Guest QR is not configured. Missing or invalid env: ${missing.join(", ")}`);
    this.code = "guest_qr_not_configured";
    this.missing = missing;
  }
}

// Validated settings, read from process.env at call time. Throws GuestQrConfigError.
const getConfig = () => {
  const missing = missingKeys();
  if (missing.length) throw new GuestQrConfigError(missing);
  const e = process.env;
  return {
    qrBaseUrl: e.GUEST_QR_BASE_URL.trim().replace(/\/$/, ""),
    shareBaseUrl: e.CAPSULE_SHARE_BASE_URL.trim().replace(/\/$/, ""),
    template: e.GUEST_QR_TEMPLATE.trim(),
    timeZone: e.GUEST_QR_TIMEZONE.trim(),
    orderType: Number(e.GUEST_QR_ORDER_TYPE),
    orderStatuses: e.GUEST_QR_ORDER_STATUSES.split(",").map((x) => Number(x.trim())).filter((x) => !Number.isNaN(x)),
    orderIdOffset: Number(e.GUEST_QR_ORDER_ID_OFFSET),
    beforeMin: Number(e.GUEST_QR_BEFORE_MIN),
    activeMin: Number(e.GUEST_QR_ACTIVE_MIN),
    maxSubscribers: Number(e.GUEST_QR_MAX_SUBSCRIBERS),
    rateLimitMax: Number(e.GUEST_QR_RATE_LIMIT_MAX),
    rateLimitWindowMs: Number(e.GUEST_QR_RATE_LIMIT_WINDOW_MIN) * 60 * 1000,
    imageWidth: Number(e.GUEST_QR_IMAGE_WIDTH),
    imageErrorLevel: e.GUEST_QR_IMAGE_ERROR_LEVEL,
    imageCacheSeconds: Number(e.GUEST_QR_IMAGE_CACHE_SECONDS),
    imageMargin: Number(e.GUEST_QR_IMAGE_MARGIN),
    phoneRegex: e.GUEST_QR_PHONE_REGEX.trim(),
    phoneDialCode: e.GUEST_QR_PHONE_DIAL_CODE.trim(),
    phoneCountryDigits: e.GUEST_QR_PHONE_DIAL_CODE.replace(/\D/g, ""),
    phoneLength: Number(e.GUEST_QR_PHONE_LENGTH),
    venueMaxChars: Number(e.GUEST_QR_VENUE_MAX_CHARS),
    otpSecret: e.ACCESS_TOKEN_SECRET.trim(),
    otpLength: OTP_RULES.length,
    otpTtlMs: OTP_RULES.ttlMs,
    otpMaxAttempts: OTP_RULES.maxAttempts,
    otpResendSec: OTP_RULES.resendSec,
    otpMaxSends: OTP_RULES.maxSends,
    smsApiKey: e.FAST2SMS_API_KEY.trim(),
  };
};

module.exports = { getConfig, missingKeys, GuestQrConfigError };
