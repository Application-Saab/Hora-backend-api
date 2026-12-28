// One row per device per event, so a refresh is not counted as a new guest.
const mongoose = require("mongoose");

const GuestQrScanSchema = new mongoose.Schema(
  {
    photographerId: { type: String, required: true, index: true },
    folderId: { type: String, required: true },
    deviceId: { type: String, required: true },
    scans: { type: Number, default: 1 },
    firstScanAt: { type: Date, default: Date.now },
    lastScanAt: { type: Date, default: Date.now },
  },
  { timestamps: false }
);

GuestQrScanSchema.index({ folderId: 1, deviceId: 1 }, { unique: true });

module.exports = mongoose.model("GuestQrScan", GuestQrScanSchema);
