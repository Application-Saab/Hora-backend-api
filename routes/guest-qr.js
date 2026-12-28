// Guest QR: photographer's permanent QR -> live event -> OTP verify -> number saved on the capsule; link sent later by cron.
const express = require("express");
const mongoose = require("mongoose");
const QRCode = require("qrcode");
const Order = require("../models/order");
const Folder = require("../models/folder");
const User = require("../models/user");
const Address = require("../models/address");
const GuestQrScan = require("../models/guestQrScan");
const GuestQrOtp = require("../models/guestQrOtp");
const { makeOtp, hashOtp, sameHash, sendOtpSms } = require("../utils/guestQrOtp");
const { getConfig, GuestQrConfigError } = require("../utils/guestQrConfig");
const { sendGuestWelcome } = require("../utils/guestQrNotify");
const { parseSlot, nowInTimeZone, isActive, orderDateStr } = require("../utils/parseTimeSlot");

const router = express.Router();

// --- tiny in-memory rate limit (per IP) -------------------------------------
const hits = new Map();
const rateLimited = (ip, max, windowMs) => {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > max;
};

// ?now=ISO overrides the clock for testing (ignored in production).
const clock = (req) => {
  const raw = (req.query && req.query.now) || (req.body && req.body.now);
  if (raw && process.env.NODE_ENV !== "production") {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
};

// Typed number -> local number that matches GUEST_QR_PHONE_REGEX, or null.
const normalizePhone = (value, cfg) => {
  const re = new RegExp(cfg.phoneRegex);
  let digits = String(value || "").replace(/\D/g, "");
  if (!re.test(digits) && digits.startsWith(cfg.phoneCountryDigits)) digits = digits.slice(cfg.phoneCountryDigits.length);
  if (!re.test(digits) && digits.startsWith("0")) digits = digits.slice(1);
  return re.test(digits) ? digits : null;
};

// Finds the photographer's active events (slot start to start + GUEST_QR_ACTIVE_MIN), closest start first.
// Errors: event_not_started, event_ended, no_live_event.
const resolveLiveEvents = async (photographerId, at, cfg) => {
  if (!mongoose.Types.ObjectId.isValid(photographerId)) return { error: "invalid_photographer" };

  const photographer = await User.findOne({
    _id: photographerId,
    role: "supplier",
    status: 1,
  }).select("_id name").lean();
  if (!photographer) return { error: "photographer_not_found" };

  const now = nowInTimeZone(cfg.timeZone, at);
  // order_date is stored as UTC midnight of the event date.
  const todayUtc = new Date(`${now.dateStr}T00:00:00.000Z`);
  const yesterdayUtc = new Date(todayUtc.getTime() - 24 * 60 * 60 * 1000);
  const orders = await Order.find({
    type: cfg.orderType,
    toId: String(photographer._id),
    order_status: { $in: cfg.orderStatuses },
    order_date: { $in: [todayUtc, yesterdayUtc] },
  }).lean();

  const items = orders
    .map((order) => {
      const slot = parseSlot(order.order_time);
      const offset = orderDateStr(order.order_date) === now.dateStr ? 0 : -1440;
      return { order, slot, offset };
    })
    .filter((x) => x.slot);

  const live = items
    .filter((x) => isActive(x.slot, now.minutes, cfg.beforeMin, cfg.activeMin, x.offset))
    .sort((a, b) => Math.abs(a.slot.start + a.offset - now.minutes) - Math.abs(b.slot.start + b.offset - now.minutes));

  if (!live.length) {
    const info = (x) => ({ eventName: x.order.eventName || "Event", slot: x.order.order_time });
    const upcoming = items
      .filter((x) => x.offset === 0 && x.slot.start - cfg.beforeMin > now.minutes)
      .sort((a, b) => a.slot.start - b.slot.start);
    if (upcoming.length) return { error: "event_not_started", event: info(upcoming[0]) };
    const ended = items.sort((a, b) => b.slot.start + b.offset - (a.slot.start + a.offset));
    if (ended.length) return { error: "event_ended", event: info(ended[0]) };
    return { error: "no_live_event" };
  }

  // A photographer can have more than one event at the same time: keep every one that has a capsule.
  const events = [];
  for (const { order } of live) {
    const orderId = Number(order.order_id);
    // Folder.orderId is stored as order_id; the customer-facing id (order_id + offset) is tried too.
    const folder = await Folder.findOne({
      orderId: { $in: [String(orderId), String(orderId + cfg.orderIdOffset)] },
    });
    if (folder) events.push({ order, folder });
  }
  if (!events.length) return { error: "capsule_not_found" };

  return { photographer, events };
};

const venueText = async (order, cfg) => {
  let text = "";
  try {
    const addr = order.addressId ? await Address.findById(order.addressId).lean() : null;
    text = (addr && addr.address1) || "";
  } catch (e) {
    text = "";
  }
  text = text.split("\n")[0].trim();
  return text.length > cfg.venueMaxChars ? `${text.slice(0, cfg.venueMaxChars - 3)}...` : text;
};

const ERROR_STATUS = {
  invalid_photographer: 404,
  photographer_not_found: 404,
  no_live_event: 404,
  event_not_started: 404,
  event_ended: 404,
  capsule_not_found: 404,
};

// Missing .env settings -> 503 (the rest of the backend keeps working); anything else -> next().
const fail = (err, res, next) => {
  if (err instanceof GuestQrConfigError) {
    console.error("[guest-qr]", err.message);
    return res.status(503).json({ error: true, code: err.code });
  }
  return next(err);
};

// Counts one QR scan per device (a failure here never breaks the guest flow).
const recordScan = async (folder, photographerId, deviceId) => {
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(String(deviceId || ""))) return;
  try {
    const now = new Date();
    const r = await GuestQrScan.updateOne(
      { folderId: String(folder._id), deviceId },
      {
        $inc: { scans: 1 },
        $set: { lastScanAt: now },
        $setOnInsert: { photographerId: String(photographerId), firstScanAt: now },
      },
      { upsert: true }
    );
    await Folder.updateOne(
      { _id: folder._id },
      { $inc: { guestQrScanCount: 1, guestQrUniqueScans: r.upsertedCount ? 1 : 0 } }
    );
  } catch (e) {
    console.error("[guest-qr] scan record failed:", e.message);
  }
};

// GET /api/guest-qr/event/:photographerId[?d=<deviceId>]  -> event to confirm (no gallery link)
router.get("/event/:photographerId", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const r = await resolveLiveEvents(req.params.photographerId, clock(req), cfg);
    if (r.error) {
      return res.status(ERROR_STATUS[r.error] || 404).json({ error: true, code: r.error, ...(r.event ? { event: r.event } : {}) });
    }
    // With several live events the scan is counted once, against the closest one.
    await recordScan(r.events[0].folder, req.params.photographerId, req.query.d);
    const events = await Promise.all(r.events.map(async ({ order, folder }) => ({
      id: String(order._id),
      eventName: order.eventName || "Event",
      venue: await venueText(order, cfg),
      slot: order.order_time,
      photosReady: folder.status === "done",
    })));
    return res.json({
      error: false,
      event: events[0],
      events, // more than one: the guest picks theirs
      phone: { regex: cfg.phoneRegex, dialCode: cfg.phoneDialCode, length: cfg.phoneLength },
      otp: { length: cfg.otpLength, resendSec: cfg.otpResendSec, ttlMin: Math.round(cfg.otpTtlMs / 60000) },
    });
  } catch (err) {
    fail(err, res, next);
  }
});

// Shared checks for send-otp / verify-otp (rate limit, phone, allow-list, live event); sends the error itself and returns null.
const prepareGuest = async (req, res, limitIp) => {
  const cfg = getConfig();
  if (limitIp && rateLimited(req.ip, cfg.rateLimitMax, cfg.rateLimitWindowMs)) {
    res.status(429).json({ error: true, code: "rate_limited" });
    return null;
  }
  const phone = normalizePhone(req.body && req.body.phone, cfg);
  if (!phone) {
    res.status(422).json({ error: true, code: "invalid_phone" });
    return null;
  }
  // Testing only: when GUEST_QR_ALLOWED_PHONES is set, other numbers are rejected.
  const allowed = (process.env.GUEST_QR_ALLOWED_PHONES || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (allowed.length && !allowed.includes(phone)) {
    res.status(403).json({ error: true, code: "phone_not_allowed" });
    return null;
  }
  // The events are re-resolved from the photographer; the guest's choice only picks one of them.
  const r = await resolveLiveEvents(req.body && req.body.photographerId, clock(req), cfg);
  if (r.error) {
    res.status(ERROR_STATUS[r.error] || 404).json({ error: true, code: r.error });
    return null;
  }
  const chosenId = String((req.body && req.body.orderId) || "");
  const chosen = chosenId
    ? r.events.find((x) => String(x.order._id) === chosenId)
    : r.events.length === 1 && r.events[0];
  if (!chosen) {
    // Never guess between events: that could send one customer's photos to another event's guest.
    const code = chosenId ? "no_live_event" : "select_event";
    res.status(chosenId ? 404 : 409).json({ error: true, code });
    return null;
  }
  // One number can register for only one of the events running together.
  const taken = r.events.find((x) => (x.folder.guestSubscribers || []).some((s) => s.phone === phone));
  const registered = taken ? { eventName: taken.order.eventName || "Event", slot: taken.order.order_time } : null;
  return { cfg, phone, folder: chosen.folder, order: chosen.order, registered };
};

// POST /api/guest-qr/send-otp  { photographerId, phone }  -> sends a one-time code by SMS
router.post("/send-otp", async (req, res, next) => {
  try {
    const g = await prepareGuest(req, res, true);
    if (!g) return;
    const { cfg, phone, registered } = g;

    if (registered) return res.json({ error: false, already: true, registered });

    const now = Date.now();
    const windowStart = now - cfg.rateLimitWindowMs;
    const existing = await GuestQrOtp.findOne({ phone });
    const recent = existing ? existing.sends.filter((t) => t.getTime() > windowStart) : [];
    if (existing && now - existing.lastSentAt.getTime() < cfg.otpResendSec * 1000) {
      const wait = Math.ceil((cfg.otpResendSec * 1000 - (now - existing.lastSentAt.getTime())) / 1000);
      return res.status(429).json({ error: true, code: "otp_cooldown", retryAfter: wait });
    }
    if (recent.length >= cfg.otpMaxSends) {
      return res.status(429).json({ error: true, code: "otp_limit" });
    }

    const otp = makeOtp();
    const sentAt = new Date(now);
    await GuestQrOtp.updateOne(
      { phone },
      {
        $set: {
          otpHash: hashOtp(phone, otp, cfg.otpSecret),
          expiresAt: new Date(now + cfg.otpTtlMs),
          attempts: 0,
          sends: [...recent, sentAt],
          lastSentAt: sentAt,
          purgeAt: new Date(now + Math.max(cfg.otpTtlMs, cfg.rateLimitWindowMs)),
        },
      },
      { upsert: true }
    );

    let sent = false;
    try {
      sent = await sendOtpSms(phone, otp, cfg);
    } catch (e) {
      console.error("[guest-qr] otp sms failed:", e.message);
    }
    if (!sent) return res.status(502).json({ error: true, code: "otp_send_failed" });
    return res.json({ error: false, sent: true, resendIn: cfg.otpResendSec, expiresIn: Math.round(cfg.otpTtlMs / 1000) });
  } catch (err) {
    fail(err, res, next);
  }
});

// Finds or creates the customer user for the verified number and returns its id.
const ensureGuestUser = async (phone) => {
  let user = await User.findOne({ phone }).select("_id").lean();
  if (!user) {
    const created = await User.create({ phone, role: "customer", fromCapsule: true });
    user = { _id: created._id };
  }
  return String(user._id);
};

// POST /api/guest-qr/verify-otp { photographerId, phone, otp } -> pre-registers the guest on the event.
router.post("/verify-otp", async (req, res, next) => {
  try {
    const g = await prepareGuest(req, res, false);
    if (!g) return;
    const { cfg, phone, folder, order, registered } = g;

    if (registered) return res.json({ error: false, subscribed: true, already: true, registered });

    const code = String((req.body && req.body.otp) || "").replace(/\D/g, "");
    const row = await GuestQrOtp.findOne({ phone });
    if (!row || row.expiresAt.getTime() < Date.now()) {
      return res.status(400).json({ error: true, code: "otp_expired" });
    }
    if (row.attempts >= cfg.otpMaxAttempts) {
      return res.status(429).json({ error: true, code: "otp_attempts" });
    }
    if (code.length !== cfg.otpLength || !sameHash(row.otpHash, hashOtp(phone, code, cfg.otpSecret))) {
      // Atomic increment so parallel guesses cannot beat the attempt limit.
      const upd = await GuestQrOtp.findOneAndUpdate({ phone }, { $inc: { attempts: 1 } }, { new: true });
      const left = Math.max(0, cfg.otpMaxAttempts - (upd ? upd.attempts : cfg.otpMaxAttempts));
      return res.status(400).json({ error: true, code: "otp_invalid", attemptsLeft: left });
    }
    // One OTP = one use.
    const used = await GuestQrOtp.deleteOne({ _id: row._id, otpHash: row.otpHash });
    if (used.deletedCount !== 1) return res.status(400).json({ error: true, code: "otp_expired" });

    const userId = await ensureGuestUser(phone);
    const result = await Folder.updateOne(
      {
        _id: folder._id,
        "guestSubscribers.phone": { $ne: phone },
        [`guestSubscribers.${cfg.maxSubscribers - 1}`]: { $exists: false },
      },
      { $push: { guestSubscribers: { phone, userId, verifiedAt: new Date(), subscribedAt: new Date(), notifiedAt: null } } }
    );

    if (result.modifiedCount === 1) {
      // "Coming soon" WhatsApp message (needs GUEST_QR_WELCOME_TEMPLATE); the link goes later via cron.
      let messageSent = false;
      try {
        messageSent = await sendGuestWelcome({ phone, eventName: order.eventName });
      } catch (e) {
        console.error("[guest-qr] welcome message failed:", e.message);
      }
      return res.json({ error: false, subscribed: true, messageSent });
    }
    const fresh = await Folder.findById(folder._id).select("guestSubscribers").lean();
    if ((fresh.guestSubscribers || []).some((x) => x.phone === phone)) {
      return res.json({ error: false, subscribed: true, already: true });
    }
    return res.status(429).json({ error: true, code: "event_full" });
  } catch (err) {
    fail(err, res, next);
  }
});

// GET /api/guest-qr/qr/:photographerId[?download=1] -> permanent QR PNG (encodes GUEST_QR_BASE_URL?p=<id>).
router.get("/qr/:photographerId", async (req, res, next) => {
  try {
    const cfg = getConfig();
    const { photographerId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(photographerId)) {
      return res.status(404).json({ error: true, code: "invalid_photographer" });
    }
    const png = await QRCode.toBuffer(`${cfg.qrBaseUrl}?p=${photographerId}`, {
      errorCorrectionLevel: cfg.imageErrorLevel,
      width: cfg.imageWidth,
      margin: cfg.imageMargin,
    });
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", cfg.imageCacheSeconds > 0 ? `public, max-age=${cfg.imageCacheSeconds}` : "no-store");
    if (req.query.download) {
      res.set("Content-Disposition", `attachment; filename="photographer-qr-${photographerId}.png"`);
    }
    return res.send(png);
  } catch (err) {
    fail(err, res, next);
  }
});

module.exports = router;
