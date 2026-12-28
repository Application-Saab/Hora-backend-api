// Helpers to read order_time slots like "5:00 PM - 6:00 PM" and check the active window.

const parseClock = (str) => {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(str || "").trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const pm = m[3].toUpperCase() === "PM";
  if (h === 12) h = 0;
  if (pm) h += 12;
  return h * 60 + min;
};

// "5:00 PM - 6:00 PM" -> { start: 1020, end: 1080 } (minutes from midnight) or null
const parseSlot = (slot) => {
  if (!slot || typeof slot !== "string" || !slot.includes("-")) return null;
  const [a, b] = slot.split("-");
  const start = parseClock(a);
  let end = parseClock(b);
  if (start === null || end === null) return null;
  if (end <= start) end += 24 * 60; // slot crossing midnight
  return { start, end };
};

// Current date (YYYY-MM-DD) and minutes-from-midnight in the given IANA timezone.
const nowInTimeZone = (timeZone, date = new Date()) => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  const hour = Number(get("hour")) % 24;
  return {
    dateStr: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: hour * 60 + Number(get("minute")),
  };
};

// Active from slot start (minus before) to start + activeMin; offsetMin shifts yesterday's orders.
const isActive = (slot, nowMin, before, activeMin, offsetMin = 0) => {
  if (!slot) return false;
  const start = slot.start + offsetMin;
  return nowMin >= start - before && nowMin <= start + activeMin;
};

// order_date (UTC midnight) -> "YYYY-MM-DD"
const orderDateStr = (orderDate) => new Date(orderDate).toISOString().slice(0, 10);

module.exports = { parseSlot, nowInTimeZone, isActive, orderDateStr };
