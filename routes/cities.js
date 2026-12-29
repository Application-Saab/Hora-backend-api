
const express = require("express");
const router = express.Router();
const City = require("../models/cities");

// GET - Active cities
router.get("/", async (req, res) => {
    try {
        const cities = await City.find({ isActive: true })
            .select("name")
            .sort({ name: 1 });

        res.status(200).json({
            success: true,
            cities,
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
});

// GET - All cities (Admin)
router.get("/admin", async (req, res) => {
    try {
        const cities = await City.find().sort({ createdAt: -1 });

        res.status(200).json({
            success: true,
            cities,
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
});

// GET - Single city
router.get("/:id", async (req, res) => {
    try {
        const city = await City.findById(req.params.id);

        if (!city) {
            return res.status(404).json({
                success: false,
                message: "City not found",
            });
        }

        res.status(200).json({
            success: true,
            city,
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
});

// POST - Add city
router.post("/", async (req, res) => {
    try {
        const { name } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({
                success: false,
                message: "City name is required",
            });
        }

        const cityName = name.trim();

        const existingCity = await City.findOne({
            name: { $regex: `^${cityName}$`, $options: "i" },
        });

        if (existingCity) {
            return res.status(409).json({
                success: false,
                message: "City already exists",
            });
        }

        const city = await City.create({
            name: cityName,
        });

        res.status(201).json({
            success: true,
            message: "City added successfully",
            city,
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
});

// PUT - Update city
router.put("/:id", async (req, res) => {
    try {
        const { name, isActive } = req.body;

        const city = await City.findById(req.params.id);

        if (!city) {
            return res.status(404).json({
                success: false,
                message: "City not found",
            });
        }

        if (name !== undefined) {
            if (!name.trim()) {
                return res.status(400).json({
                    success: false,
                    message: "City name is required",
                });
            }

            const existingCity = await City.findOne({
                _id: { $ne: req.params.id },
                name: { $regex: `^${name.trim()}$`, $options: "i" },
            });

            if (existingCity) {
                return res.status(409).json({
                    success: false,
                    message: "City already exists",
                });
            }

            city.name = name.trim();
        }

        if (isActive !== undefined) {
            city.isActive = isActive;
        }

        await city.save();

        res.status(200).json({
            success: true,
            message: "City updated successfully",
            city,
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message,
        });
    }
});


module.exports = router;
