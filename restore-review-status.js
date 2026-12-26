
require("dotenv").config();

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const orderModel = require("./models/order");

const VALID_STATUSES = ["pending", "positive", "negative"];
const BATCH_SIZE = 500;

async function restoreReviewStatus() {
    let connected = false;

    try {
        // Default mode is DRY RUN.
        // Actual update only when command includes --apply.
        const applyChanges = process.argv.includes("--apply");

        console.log(
            applyChanges
                ? "⚠️ APPLY MODE: Database updates are enabled."
                : "DRY RUN MODE: No database changes will be made."
        );

        // Backup file should be in the same folder as this script.
        const backupPath = path.join(__dirname, "hora-prod.orders.json");

        if (!fs.existsSync(backupPath)) {
            throw new Error(`Backup file not found: ${backupPath}`);
        }

        const backupData = JSON.parse(
            fs.readFileSync(backupPath, "utf8")
        );

        const backupOrders = Array.isArray(backupData)
            ? backupData
            : backupData.orders || backupData.data || backupData.documents;

        if (!Array.isArray(backupOrders)) {
            throw new Error(
                "Backup JSON format is not supported. Expected an array of orders."
            );
        }

        console.log("Backup orders:", backupOrders.length);

        // Connect to the same database used by the backend.
        await mongoose.connect(
            `mongodb+srv://${process.env.MONGO_USER}:${process.env.MONGO_PASS}@${process.env.MONGO_CLUSTER}/${process.env.MONGO_DATABASE}?retryWrites=true&w=majority`
        );

        connected = true;
        console.log("Database connected.");

        // Build backup map and detect duplicate order IDs.
        const backupMap = new Map();
        const duplicateBackupIds = new Set();

        let invalidBackup = 0;

        for (const order of backupOrders) {
            if (
                !order ||
                !Object.prototype.hasOwnProperty.call(order, "order_id") ||
                !Object.prototype.hasOwnProperty.call(order, "reviewStatus")
            ) {
                invalidBackup++;
                continue;
            }

            const orderId = Number(order.order_id);
            const status = order.reviewStatus;

            if (
                !Number.isSafeInteger(orderId) ||
                !VALID_STATUSES.includes(status)
            ) {
                invalidBackup++;
                continue;
            }

            if (duplicateBackupIds.has(orderId)) {
                continue;
            }

            if (backupMap.has(orderId)) {
                backupMap.delete(orderId);
                duplicateBackupIds.add(orderId);
                continue;
            }

            backupMap.set(orderId, status);
        }

        console.log("Valid unique backup orders:", backupMap.size);
        console.log("Duplicate backup order IDs:", duplicateBackupIds.size);
        console.log("Invalid backup records:", invalidBackup);

        const orderIds = Array.from(backupMap.keys());

        let matched = 0;
        let notFound = 0;
        let ambiguous = 0;
        let unchanged = 0;
        let wouldUpdate = 0;
        let updated = 0;

        // Process in batches to avoid one huge database query.
        for (let i = 0; i < orderIds.length; i += BATCH_SIZE) {
            const batchIds = orderIds.slice(i, i + BATCH_SIZE);

            const liveOrders = await orderModel.collection
                .find(
                    { order_id: { $in: batchIds } },
                    { projection: { _id: 1, order_id: 1, reviewStatus: 1 } }
                )
                .toArray();

            // Group live orders by order_id.
            const liveMap = new Map();

            for (const liveOrder of liveOrders) {
                const id = Number(liveOrder.order_id);

                if (!liveMap.has(id)) {
                    liveMap.set(id, []);
                }

                liveMap.get(id).push(liveOrder);
            }

            const operations = [];

            for (const orderId of batchIds) {
                const liveMatches = liveMap.get(orderId) || [];

                if (liveMatches.length === 0) {
                    notFound++;
                    continue;
                }

                // Never update if multiple live orders have the same order_id.
                if (liveMatches.length !== 1) {
                    ambiguous++;
                    continue;
                }

                matched++;

                const liveOrder = liveMatches[0];
                const backupStatus = backupMap.get(orderId);

                if (liveOrder.reviewStatus === backupStatus) {
                    unchanged++;
                    continue;
                }

                wouldUpdate++;

                if (applyChanges) {
                    operations.push({
                        updateOne: {
                            filter: { _id: liveOrder._id },
                            update: {
                                $set: {
                                    reviewStatus: backupStatus
                                }
                            }
                        }
                    });
                }
            }

            if (applyChanges && operations.length > 0) {
                const result = await orderModel.collection.bulkWrite(
                    operations,
                    { ordered: false }
                );

                updated += result.modifiedCount;
            }

            console.log(
                `Processed ${Math.min(i + BATCH_SIZE, orderIds.length)} / ${orderIds.length}`
            );
        }

        console.log("\n========== RESTORE SUMMARY ==========");
        console.log("Mode:", applyChanges ? "APPLY" : "DRY RUN");
        console.log("Matched orders:", matched);
        console.log("Orders not found:", notFound);
        console.log("Duplicate live order IDs skipped:", ambiguous);
        console.log("Already correct:", unchanged);
        console.log("Orders needing update:", wouldUpdate);
        console.log("Successfully updated:", updated);
        console.log("=====================================");

        if (!applyChanges) {
            console.log(
                "\nNo changes made. Review the summary before running with --apply."
            );
        }

    } catch (error) {
        console.error("RESTORE ERROR:", error);
        process.exitCode = 1;
    } finally {
        if (connected) {
            await mongoose.disconnect();
            console.log("Database disconnected.");
        }
    }
}

restoreReviewStatus();
