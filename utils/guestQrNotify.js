// Sends the "coming soon" message and the capsule link to guests (DRY_RUN logs instead of sending).
const Folder = require("../models/folder");
const { sendWhatsApp } = require("./whatsappService");
const { getConfig } = require("./guestQrConfig");

let running = false;

// Returns true only if a message was really sent.
const sendGuestLink = async ({ phone, shortCode, orderId }) => {
  const cfg = getConfig();
  const link = `${cfg.shareBaseUrl}/eventcapsule/share/${shortCode}`;
  if (process.env.GUEST_QR_DRY_RUN === "true") {
    console.log(`[guest-qr] DRY RUN would send ${cfg.template} to ${phone}: ${link}`);
    return false;
  }
  // folder.orderId is the DB order_id; customers see order_id + offset.
  const withOrderId = process.env.GUEST_QR_TEMPLATE_USES_ORDER_ID === "true";
  const shownOrderId = Number(orderId) + cfg.orderIdOffset;
  return sendWhatsApp(phone, cfg.template, link, withOrderId ? shownOrderId : null);
};

// "Coming soon" message after OTP (optional GUEST_QR_WELCOME_TEMPLATE, one variable = event name).
const sendGuestWelcome = async ({ phone, eventName }) => {
  const template = (process.env.GUEST_QR_WELCOME_TEMPLATE || "").trim();
  if (!template) return false;
  const name = String(eventName || "").trim() || "your event";
  if (process.env.GUEST_QR_DRY_RUN === "true") {
    console.log(`[guest-qr] DRY RUN would send ${template} to ${phone}: ${name}`);
    return false;
  }
  return sendWhatsApp(phone, template, name, null);
};

const markNotified = (folderId, phone) =>
  Folder.updateOne(
    { _id: folderId },
    { $set: { "guestSubscribers.$[s].notifiedAt": new Date() } },
    { arrayFilters: [{ "s.phone": phone, "s.notifiedAt": null }] }
  );

const notifyGuestSubscribers = async () => {
  if (running) return;
  running = true;
  try {
    const folders = await Folder.find({
      status: "done",
      shortCode: { $exists: true, $ne: null },
      guestSubscribers: { $elemMatch: { notifiedAt: null } },
    }).select("shortCode orderId guestSubscribers");

    for (const folder of folders) {
      for (const sub of folder.guestSubscribers) {
        if (sub.notifiedAt) continue;
        const ok = await sendGuestLink({ phone: sub.phone, shortCode: folder.shortCode, orderId: folder.orderId });
        // Only mark as notified when the message really went out, so failures are retried.
        if (ok) await markNotified(folder._id, sub.phone);
      }
    }
  } catch (err) {
    console.error("[guest-qr] notify failed:", err.message);
  } finally {
    running = false;
  }
};

module.exports = notifyGuestSubscribers;
module.exports.sendGuestLink = sendGuestLink;
module.exports.sendGuestWelcome = sendGuestWelcome;
module.exports.markNotified = markNotified;
