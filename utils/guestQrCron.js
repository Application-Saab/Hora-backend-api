// Starts the guest QR WhatsApp cron when GUEST_QR_CRON=true and .env is complete.
const notifyGuestSubscribers = require("./guestQrNotify");
const { missingKeys } = require("./guestQrConfig");

const startGuestQrCron = (cron) => {
  const missing = missingKeys();
  if (missing.length) {
    console.warn("[guest-qr] disabled, missing or invalid .env settings:", missing.join(", "));
    return;
  }
  if (process.env.GUEST_QR_CRON !== "true") return;
  const schedule = process.env.GUEST_QR_CRON_SCHEDULE;
  if (!cron.validate(schedule)) {
    console.error("[guest-qr] GUEST_QR_CRON_SCHEDULE is not a valid cron expression");
    return;
  }
  cron.schedule(schedule, notifyGuestSubscribers);
};

module.exports = startGuestQrCron;
