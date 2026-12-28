// OTP helpers for guest QR (same Fast2SMS sender as app login; only a hash of the OTP is stored).
const crypto = require("crypto");
const axios = require("axios");
const commonFunction = require("../store/commonFunction");

// Guest-only limits (the app login has none).
const OTP_RULES = {
  length: 4, // commonFunction.OTP() gives 4 digits
  ttlMs: 5 * 60 * 1000, // OTP valid for 5 min
  maxAttempts: 5, // wrong entries before a new OTP is needed
  resendSec: 30, // wait before asking for another OTP
  maxSends: 3, // OTPs per number inside GUEST_QR_RATE_LIMIT_WINDOW_MIN
};

const makeOtp = () => String(commonFunction.OTP());

// HMAC so a leaked database row cannot be reversed by trying all 10^length codes.
const hashOtp = (phone, otp, secret) =>
  crypto.createHmac("sha256", secret).update(`${phone}:${otp}`).digest("hex");

const sameHash = (a, b) => {
  const x = Buffer.from(String(a), "hex");
  const y = Buffer.from(String(b), "hex");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// Sends the OTP by SMS (same Fast2SMS DLT sender/template as /otp_generate in routes/user.js). GUEST_QR_DRY_RUN=true only logs it (for local testing; never returned to the client).
const sendOtpSms = async (phone, otp, cfg) => {
  if (process.env.GUEST_QR_DRY_RUN === "true") {
    console.log(`[guest-qr] DRY RUN otp for ${phone}: ${otp}`);
    return true;
  }
  const url =
    `https://www.fast2sms.com/dev/bulkV2?authorization=${cfg.smsApiKey}&route=dlt` +
    `&sender_id=HORASR&message=207805` +
      `&variables_values=${otp}|${otp}&numbers=${phone}`;
  const { data } = await axios.get(url, { timeout: 10000 });
  return !!(data && data.return === true);
};

module.exports = { OTP_RULES, makeOtp, hashOtp, sameHash, sendOtpSms };
