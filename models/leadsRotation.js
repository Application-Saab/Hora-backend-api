const mongoose = require("mongoose");

const leadRotationSchema = new mongoose.Schema(
    {
        role: {
            type: String,
            enum: ["eventPlanner", "dtOwner"],
            required: true,
            unique: true
        },
        counter: {
            type: Number,
            default: 0
        }
    },
    {
        timestamps: true
    }
);

module.exports = mongoose.model("leadRotation", leadRotationSchema);