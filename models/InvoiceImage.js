const mongoose = require('mongoose');

// Ek order ke liye ek record. Purane fields = PROFORMA invoice (isliye purana data nahi tootega).
// final* fields = us order ka INVOICE (ek proforma ka ek hi invoice).
const schema = new mongoose.Schema(
  {
    orderId: { type: Number, required: true, unique: true },

    // ---- Proforma invoice ----
    image: { type: String, default: '' },      // empty until the proforma image is uploaded
    invoiceDate: { type: Date },               // proforma date, set once
    invoiceNo: { type: String, default: '' },
    customerName: { type: String, default: '' },
    phone: { type: String, default: '' },
    total: { type: Number, default: 0 },

    // ---- Invoice (proforma ke baad) ----
    finalImage: { type: String, default: '' },
    finalImageAt: { type: Date },              // image cache-busting (?v=) ke liye
    finalInvoiceDate: { type: Date },          // invoice date, set once
    finalInvoiceNo: { type: String, default: '' }
  },
  { timestamps: true }
);

module.exports = mongoose.model('InvoiceImage', schema);