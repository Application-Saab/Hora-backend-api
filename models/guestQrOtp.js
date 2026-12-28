// One OTP row per phone (hash only), auto-deleted by TTL on purgeAt.
const mongoose = require("mongoose");

const GuestQrOtpSchema = new mongoose.Schema({
  phone: { type: String, required: true, unique: true },
  otpHash: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
  sends: { type: [Date], default: [] }, // when OTPs were sent (for the per-window limit)
  lastSentAt: { type: Date, required: true },
  purgeAt: { type: Date, required: true },
});

GuestQrOtpSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("GuestQrOtp", GuestQrOtpSchema);
