
const mongoose = require("mongoose");
const fs = require("fs");
const csv = require("csv-parser");
const path = require("path");

require("dotenv").config({
    path: path.resolve(__dirname, "../.env")
});

const Lead = require("../models/leads");
const Team = require("../models/team");

const CSV_FILE = path.resolve(
    __dirname,
    "../All-customers-members-1797918920897.csv"
);

const BATCH_SIZE = 2000;

let totalRead = 0;
let totalInserted = 0;
let totalExisting = 0;
let totalInvalid = 0;
let totalAgentMatched = 0;
let totalAgentNotMatched = 0;

// =====================================
// REQUIRED CSV HEADERS
// =====================================

const REQUIRED_HEADERS = [
    "Phone number",
    "Agent Phone Number",
    "Customer Date Created",
    "Source"
];

// =====================================
// PHONE NORMALIZATION
// =====================================

const sanitizePhone = (phone) => {
    if (!phone) return "";

    const cleaned = String(phone).replace(/\D/g, "");

    return cleaned.length >= 10
        ? cleaned.slice(-10)
        : cleaned;
};

// =====================================
// LOAD EXISTING LEADS
// =====================================

async function loadExistingLeadData() {
    console.log("[CSV Import] Loading existing leads...");

    const existingPhoneSet = new Set();

    const cursor = Lead.find(
        {},
        { phoneNumber: 1 }
    )
        .lean()
        .cursor();

    let scanned = 0;

    for await (const lead of cursor) {
        scanned++;

        const phone = sanitizePhone(lead.phoneNumber);

        if (phone) {
            existingPhoneSet.add(phone);
        }
    }

    console.log("[CSV Import] Existing leads loaded:", scanned);

    return existingPhoneSet;
}

// =====================================
// LOAD TEAM AGENTS
// =====================================

async function loadTeamAgents() {
    console.log("[CSV Import] Loading Team agents...");

    const agents = await Team.find(
        {},
        {
            name: 1,
            number: 1
        }
    ).lean();

    const agentMap = new Map();

    for (const agent of agents) {
        const normalizedNumber = sanitizePhone(agent.number);

        if (!normalizedNumber || !agent.name) {
            continue;
        }

        if (!agentMap.has(normalizedNumber)) {
            agentMap.set(normalizedNumber, {
                name: agent.name,
                number: normalizedNumber
            });
        }
    }

    console.log("[CSV Import] Team agents loaded:", agentMap.size);

    return agentMap;
}

// =====================================
// INSERT BATCH
// =====================================

async function insertBatch(batch, existingPhoneSet, agentMap) {
    if (!batch.length) return;

    const uniqueRows = [];
    const batchPhoneSet = new Set();

    // Remove duplicate customer numbers inside CSV.
    for (const row of batch) {
        if (batchPhoneSet.has(row.phoneNumber)) {
            totalExisting++;
            continue;
        }

        batchPhoneSet.add(row.phoneNumber);
        uniqueRows.push(row);
    }

    const operations = [];

    const agentMatchByPhone = new Map();

    for (const row of uniqueRows) {
        // Skip leads already present in DB.
        if (existingPhoneSet.has(row.phoneNumber)) {
            totalExisting++;
            continue;
        }

        const leadDocument = {
            phoneNumber: row.phoneNumber,
            source: row.source,
            date: row.date,
            isScriptLeads: true
        };

        // Match CSV Agent Phone Number with Team number.
        const csvAgentPhone = sanitizePhone(row.agentPhone);

        // Save CSV agent number even if Team match is not found.
        if (csvAgentPhone) {
            leadDocument.agent_phone = csvAgentPhone;
        }

        const matchedAgent = csvAgentPhone
            ? agentMap.get(csvAgentPhone)
            : null;

        if (matchedAgent) {
            leadDocument.agentName = matchedAgent.name;
            leadDocument.agent_phone = matchedAgent.number;
        }

        agentMatchByPhone.set(
            row.phoneNumber,
            Boolean(matchedAgent)
        );

        operations.push({
            updateOne: {
                filter: {
                    phoneNumber: row.phoneNumber
                },
                update: {
                    $setOnInsert: leadDocument
                },
                upsert: true
            }
        });

        // Avoid duplicate customer numbers in later batches.
        existingPhoneSet.add(row.phoneNumber);
    }

    if (!operations.length) return;

    const result = await Lead.bulkWrite(
        operations,
        { ordered: false }
    );

    const inserted = result.upsertedCount || 0;

    totalInserted += inserted;

    totalExisting += operations.length - inserted;

    // Count agent matches only for successfully inserted records.
    if (result.upsertedIds) {
        for (const value of Object.values(result.upsertedIds)) {
            if (!value) continue;
        }
    }

    // Note: these two counters represent attempted agent matches
    // for rows sent to bulkWrite, including concurrent insert races.
    for (const matched of agentMatchByPhone.values()) {
        if (matched) {
            totalAgentMatched++;
        } else {
            totalAgentNotMatched++;
        }
    }

    console.log("[CSV Import] Batch progress:", {
        inserted: totalInserted,
        existing: totalExisting,
        agentMatched: totalAgentMatched,
        agentNotMatched: totalAgentNotMatched
    });
}

// =====================================
// MAIN CSV IMPORT
// =====================================

async function importCSV() {
    try {
        if (!process.env.DATABASE_URL) {
            throw new Error("DATABASE_URL is missing in .env");
        }

        if (!fs.existsSync(CSV_FILE)) {
            throw new Error(`CSV file not found: ${CSV_FILE}`);
        }

        await mongoose.connect(process.env.DATABASE_URL);

        console.log("Database connected");

        console.log(
            "Target collection:",
            Lead.collection.name
        );

        // Read CSV and validate headers before loading/inserting.
        const allRows = [];

        let actualHeaders = [];

        const stream = fs.createReadStream(CSV_FILE).pipe(
            csv({
                mapHeaders: ({ header }) => header.trim()
            })
        );

        for await (const row of stream) {
            if (actualHeaders.length === 0) {
                actualHeaders = Object.keys(row);
            }

            totalRead++;

            const phoneNumber = sanitizePhone(
                row["Phone number"]
            );

            if (!phoneNumber || phoneNumber.length !== 10) {
                totalInvalid++;
                continue;
            }

            const leadData = {
                phoneNumber,

                source: String(
                    row["Source"] || ""
                ).trim(),

                // Preserve complete date and time as CSV text.
                date: String(
                    row["Customer Date Created"] || ""
                ).trim(),

                agentPhone: sanitizePhone(
                    row["Agent Phone Number"]
                )
            };

            allRows.push(leadData);
        }

        // Validate required headers.
        const missingHeaders = REQUIRED_HEADERS.filter(
            header => !actualHeaders.includes(header)
        );

        if (missingHeaders.length) {
            throw new Error(
                `CSV headers missing: ${missingHeaders.join(", ")}`
            );
        }

        console.log("[CSV Import] CSV rows loaded:", allRows.length);

        // Load existing DB leads only after header validation.
        const existingPhoneSet = await loadExistingLeadData();

        // Load Team agents once.
        const agentMap = await loadTeamAgents();

        // Process batches.
        for (
            let i = 0;
            i < allRows.length;
            i += BATCH_SIZE
        ) {
            const batch = allRows.slice(i, i + BATCH_SIZE);

            await insertBatch(
                batch,
                existingPhoneSet,
                agentMap
            );
        }

        console.log("\n========== IMPORT COMPLETE ==========");

        console.log({
            totalRead,
            totalInserted,
            totalExisting,
            totalInvalid,
            totalAgentMatched,
            totalAgentNotMatched
        });

    } catch (error) {
        console.error("[CSV Import Error]", error);

    } finally {
        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
        }

        console.log("Database disconnected");
    }
}

importCSV();
