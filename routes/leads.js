const Lead = require('../models/leads2');
const { google } = require("googleapis");
const fs = require("fs");
const express = require("express");
const router = express.Router();
const Order = require("../models/order");
const CallLog = require('../models/callLogs');
const Team = require("../models/team");
const Attendance = require("../models/attendence");
const User = require("../models/user");
const LeadRotation = require("../models/leadsRotation");
const UserModel = require("../models/user");
const axios = require("axios");
const {
    computePriority,
    comparePriority,
    TAGS,
} = require("../utils/priority");


const credentials = JSON.parse(fs.readFileSync("google-sheet.json", "utf-8"));
const { client_email, private_key } = credentials;
const spreadsheetId = "1q4i0Zu5MmRzme6ArkkWz5m2NbCCQIxdScF7Z9eFHEm0";

const auth = new google.auth.JWT({
    email: client_email,
    key: private_key,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});

const sanitizePhone = (phone) => {
    if (!phone) return "";
    const cleaned = String(phone).replace(/\D/g, "");
    return cleaned.length >= 10 ? cleaned.slice(-10) : cleaned;
};


const getAgentPhone = async (agentName) => {
    if (!agentName) return "";

    const team = await Team.findOne({
        name: { $regex: `^${agentName.trim()}$`, $options: "i" }
    });

    if (!team) return "";

    return team.number || team.alternativeNumber || "";
};



async function upsertLead(filter, update) {
    const options = {
        new: true,
        upsert: true,
        runValidators: true,
        setDefaultsOnInsert: true,
    };

    try {
        console.log("[Lead-Upsert] Filter:", filter);
        console.log("[Lead-Upsert] Source being saved:", update?.$set?.source);
        console.log("[Lead-Upsert] Update payload:", update);

        const lead = await Lead.findOneAndUpdate(
            filter,
            update,
            options
        );

        console.log("[Lead-Upsert] Saved DB document:", {
            id: lead?._id,
            phoneNumber: lead?.phoneNumber,
            source: lead?.source,
            agentName: lead?.agentName,
        });

        return lead;

    } catch (err) {
        console.error("[Lead-Upsert] Error:", err);

        if (err.code === 11000) {
            const lead = await Lead.findOneAndUpdate(
                filter,
                update,
                { ...options, upsert: false }
            );

            console.log("[Lead-Upsert] Duplicate retry result:", {
                id: lead?._id,
                source: lead?.source,
            });

            return lead;
        }

        throw err;
    }
}


async function syncLeadsFromSheet() {
    try {
        console.log("[Incremental Sheet Sync Triggered]");

        let tracker = await Lead.findOne({ phoneNumber: "SYNC_TRACKER_ROW" });

        let startRow = 2;
        if (tracker && tracker.lastSyncedRow && tracker.lastSyncedRow > 0) {
            startRow = tracker.lastSyncedRow + 1;
        }

        const range = `Assigned leads!A${startRow}:Z`;
        console.log(`[Cron] Fetching new data starting from Row: ${startRow}...`);

        const sheets = google.sheets({ version: "v4", auth });
        const response = await sheets.spreadsheets.values.get({
            spreadsheetId,
            range,
        });

        const newRows = response.data.values || [];

        if (!newRows.length) {
            console.log("[Cron] No new rows added in Google Sheet.");
            return;
        }

        console.log(`[Cron] Found ${newRows.length} new rows. Processing...`);


        const teamMembers = await Team.find({})
            .select("name number")
            .lean();

        console.log("[Cron] Team members fetched:", teamMembers.length);

        const normalizeName = (name) =>
            String(name || "")
                .trim()
                .toLowerCase()
                .replace(/\s+/g, " ");

        const leadsToInsert = [];

        for (const row of newRows) {
            const rawPhone = row[0] || "";
            const rawAgent = row[1] || "";
            const rawSource = row[2] || "";
            const rawDate = row[3] || null;
            const raweventDate = row[4] || null;
            const rawOrderSummary = row[5] || "";
            const rawEventDetails = row[6] || "";

            if (!rawPhone && !rawAgent) continue;

            const agentName = String(rawAgent).trim();
            const normalizedAgent = normalizeName(agentName);

            // 1. Exact full-name match
            let teamMember = teamMembers.find(
                (member) =>
                    normalizeName(member.name) === normalizedAgent
            );

            // 2. Partial name match, only if exact match is unavailable
            if (!teamMember && normalizedAgent) {
                teamMember = teamMembers.find((member) => {
                    const teamName = normalizeName(member.name);

                    return (
                        teamName.startsWith(normalizedAgent + " ") ||
                        normalizedAgent.startsWith(teamName + " ")
                    );
                });
            }

            const agentPhone = teamMember?.number
                ? sanitizePhone(teamMember.number)
                : null;

            leadsToInsert.push({
                phoneNumber: sanitizePhone(rawPhone),
                agentName,
                source: String(rawSource).trim(),
                date: String(rawDate).trim(),
                eventDate: String(raweventDate).trim(),
                orderSummary: String(rawOrderSummary).trim(),
                eventDetails: String(rawEventDetails).trim(),
                agent_phone: agentPhone,
                lastSyncedRow: 0
            });
        }

        console.log("[Cron] Prepared leads:", leadsToInsert.length);

        if (leadsToInsert.length > 0) {
            await Lead.insertMany(leadsToInsert, { ordered: false });
            console.log("[Cron] Leads inserted successfully");
        }


        const newLastRow = startRow + newRows.length - 1;

        await Lead.findOneAndUpdate(
            { phoneNumber: "SYNC_TRACKER_ROW" },
            {
                phoneNumber: "SYNC_TRACKER_ROW",
                agentName: "SYSTEM_TRACKER",
                source: "SYSTEM_TRACKER",
                lastSyncedRow: newLastRow,
                date: new Date()
            },
            { upsert: true, new: true }
        );

        console.log(`[Cron] Sync finished! Successfully processed till Row ${newLastRow}.`);

    } catch (error) {
        console.error("[Cron Error] Failed to sync leads:", error.message);
    }
}
// syncLeadsFromSheet();


const fetchAnalyticsFast = async (groupByField, startDate, endDate, source) => {
    const normalize = (value) =>
        String(value || "")
            .trim()
            .toLowerCase()
            .replace(/\s+/g, " ");

    const parseStartDate = (dateStr) => {
        if (!dateStr) return null;

        const value = String(dateStr).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;

        const date = new Date(`${value}T00:00:00.000Z`);
        return isNaN(date.getTime()) ? null : date;
    };

    const parseEndDate = (dateStr) => {
        if (!dateStr) return null;

        const value = String(dateStr).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;

        const date = new Date(`${value}T23:59:59.999Z`);
        return isNaN(date.getTime()) ? null : date;
    };

    const parseDDMMYYYY = (dateStr) => {
        if (!dateStr) return null;

        const parts = String(dateStr).trim().split("/");
        if (parts.length !== 3) return null;

        const [day, month, year] = parts.map(Number);

        if (!day || !month || !year) return null;

        const date = new Date(Date.UTC(year, month - 1, day));

        if (
            date.getUTCDate() !== day ||
            date.getUTCMonth() !== month - 1 ||
            date.getUTCFullYear() !== year
        ) {
            return null;
        }

        return date;
    };

    const start = parseStartDate(startDate);
    const end = parseEndDate(endDate);

    if (startDate && !start) {
        throw new Error(`Invalid startDate: ${startDate}`);
    }

    if (endDate && !end) {
        throw new Error(`Invalid endDate: ${endDate}`);
    }

    if (start && end && start > end) {
        throw new Error("startDate cannot be after endDate");
    }

    // 1. Build Lead query
    const leadQuery = {
        phoneNumber: {
            $exists: true,
            $nin: ["", "SYNC_TRACKER_ROW"]
        },
        agentName: {
            $ne: "SYSTEM_TRACKER"
        },
        source: {
            $ne: "SYSTEM_TRACKER"
        }
    };

    // 2. Filter selected sources
    if (source && groupByField === "source") {
        const selectedSources = (
            Array.isArray(source) ? source : [source]
        )
            .flatMap((item) => String(item).split("|"))
            .map((item) => item.trim())
            .filter(Boolean);

        if (selectedSources.length === 1) {
            leadQuery.source = selectedSources[0];
        } else if (selectedSources.length > 1) {
            leadQuery.source = { $in: selectedSources };
        }
    }

    // 3. Fetch leads
    let leads = await Lead.find(
        leadQuery,
        {
            agentName: 1,
            [groupByField]: 1,
            date: 1,
            phoneNumber: 1,
            eventDate: 1,
            eventDetails: 1,
            orderSummary: 1
        }
    ).lean();

    // 4. Filter leads by Google Sheet date
    if (start || end) {
        leads = leads.filter((lead) => {
            const leadDate = parseDDMMYYYY(lead.date);

            if (!leadDate) return false;
            if (start && leadDate < start) return false;
            if (end && leadDate > end) return false;

            return true;
        });
    }

    const statsMap = {};
    let totalLeadsCount = 0;

    const normalizePhone = (phone) => {
        if (!phone) return "";

        const cleaned = String(phone).replace(/\D/g, "");

        if (cleaned.length === 12 && cleaned.startsWith("91")) {
            return cleaned.slice(2);
        }

        return cleaned;
    };

    const phoneSources = new Map();

    for (const lead of leads) {
        const groupName = String(
            lead[groupByField] || "Unknown"
        ).trim();

        const sourceKey = normalize(groupName);
        const phone = normalizePhone(lead.phoneNumber);

        if (!statsMap[sourceKey]) {
            statsMap[sourceKey] = {
                name: groupName,
                totalLeadsAssigned: 0,
                orderConfirmed: 0,
                eventDateCount: 0,
                eventDetailsCount: 0,
                orderSummaryCount: 0
            };
        }

        statsMap[sourceKey].totalLeadsAssigned++;
        totalLeadsCount++;


        const hasValue = (value) => {
            const normalizedValue = String(value ?? "").trim();

            return normalizedValue !== "" &&
                normalizedValue.toUpperCase() !== "#N/A";
        };

        if (hasValue(lead.eventDate)) {
            statsMap[sourceKey].eventDateCount++;
        }

        if (hasValue(lead.eventDetails)) {
            statsMap[sourceKey].eventDetailsCount++;
        }

        if (hasValue(lead.orderSummary)) {
            statsMap[sourceKey].orderSummaryCount++;
        }

        if (phone) {
            if (!phoneSources.has(phone)) {
                phoneSources.set(phone, new Set());
            }

            phoneSources.get(phone).add(sourceKey);
        }
    }

    if (!leads.length) {
        return {
            totalLeads: 0,
            list: []
        };
    }

    // 6. Fetch confirmed orders by status
    const orderQuery = {
        phone_no: {
            $exists: true,
            $nin: ["", null]
        },
        status: 1
    };

    if (start || end) {
        orderQuery.createdAt = {};

        if (start) orderQuery.createdAt.$gte = start;
        if (end) orderQuery.createdAt.$lte = end;
    }

    const matchingOrders = await Order.find(
        orderQuery,
        {
            phone_no: 1,
            createdAt: 1
        }
    ).lean();

    // 7. Match orders using phone number
    for (const order of matchingOrders) {
        const phone = normalizePhone(order.phone_no);

        if (!phone) continue;

        const matchedSources = phoneSources.get(phone);

        if (!matchedSources) continue;

        for (const sourceKey of matchedSources) {
            if (statsMap[sourceKey]) {
                statsMap[sourceKey].orderConfirmed++;
            }
        }
    }

    // 8. Prepare final response
    const resultList = Object.keys(statsMap).map((key) => {
        const item = statsMap[key];
        const total = item.totalLeadsAssigned;
        const confirmed = item.orderConfirmed;

        const ratio = total > 0
            ? ((confirmed / total) * 100).toFixed(2)
            : "0.00";

        return {
            name: item.name,
            totalLeadsAssigned: total,
            orderConfirmed: confirmed,
            eventDateCount: item.eventDateCount,
            eventDetailsCount: item.eventDetailsCount,
            orderSummaryCount: item.orderSummaryCount,
            conversionRatio: `${ratio}%`
        };
    });

    resultList.sort(
        (a, b) => b.totalLeadsAssigned - a.totalLeadsAssigned
    );

    return {
        totalLeads: totalLeadsCount,
        list: resultList
    };
};


const fetchAgentAnalyticsFast = async (groupByField, startDate, endDate) => {

    const parseStartDate = (dateStr) => {
        if (!dateStr) return null;
        const value = String(dateStr).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
        const date = new Date(`${value}T00:00:00.000Z`);
        return isNaN(date.getTime()) ? null : date;
    };

    const parseEndDate = (dateStr) => {
        if (!dateStr) return null;
        const value = String(dateStr).trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
        const date = new Date(`${value}T23:59:59.999Z`);
        return isNaN(date.getTime()) ? null : date;
    };

    const start = parseStartDate(startDate);
    const end = parseEndDate(endDate);

    if (startDate && !start) throw new Error(`Invalid startDate: ${startDate}`);
    if (endDate && !end) throw new Error(`Invalid endDate: ${endDate}`);

    const parseDDMMYYYY = (dateStr) => {
        if (!dateStr || typeof dateStr !== "string") return null;
        const parts = dateStr.trim().split("/");
        if (parts.length !== 3) return null;
        const [day, month, year] = parts.map(Number);
        if (!day || !month || !year) return null;
        return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
    };

    const normalize = (str) => String(str || "").trim().toLowerCase().replace(/\s+/g, " ");

    // 2. Fetch Leads (Primary Source for Agents)
    const leadQuery = {
        phoneNumber: { $exists: true, $nin: ["", "SYNC_TRACKER_ROW"] },
        agentName: { $exists: true, $ne: "SYSTEM_TRACKER" },
        source: { $exists: true, $ne: "SYSTEM_TRACKER" }
    };

    let leads = await Lead.find(leadQuery, {
        agentName: 1, [groupByField]: 1, date: 1, eventDetails: 1, orderSummary: 1, eventDate: 1
    }).lean();

    // In-memory Date range filter for Leads ("DD/MM/YYYY")
    if (start || end) {
        leads = leads.filter((lead) => {
            if (!lead.date) return false;
            const leadDate = parseDDMMYYYY(lead.date);
            if (!leadDate) return false;

            if (start && leadDate < start) return false;
            if (end && leadDate > end) return false;
            return true;
        });
    }

    // 3. Prepare Stats Bucket solely based on Leads Sheet
    const statsMap = {};

    for (const lead of leads) {
        const rawName = String(lead[groupByField] || "").trim() || "Unknown";
        const key = normalize(rawName);

        if (!statsMap[key]) {
            statsMap[key] = {
                displayName: rawName, totalLeadsAssigned: 0, orderConfirmed: 0, eventDetailsCount: 0, orderSummaryCount: 0, eventDateCount: 0
            };
        }
        statsMap[key].totalLeadsAssigned++;


        if (
            lead.eventDetails != null &&
            String(lead.eventDetails).trim() !== "" &&
            String(lead.eventDetails).trim() !== "#N/A"
        ) {
            statsMap[key].eventDetailsCount++;
        }

        if (
            lead.orderSummary != null &&
            String(lead.orderSummary).trim() !== "" &&
            String(lead.orderSummary).trim() !== "#N/A"
        ) {
            statsMap[key].orderSummaryCount++;
        }

        if (
            lead.eventDate != null &&
            String(lead.eventDate).trim() !== "" &&
            String(lead.eventDate).trim() !== "#N/A"
        ) {
            statsMap[key].eventDateCount++;
        }
    }

    // 4. Fetch Orders
    const orderQuery = {
        order_taken_by: { $exists: true, $nin: ["", null] },
        status: 1
    };
    if (start || end) {
        orderQuery.createdAt = {};
        if (start) orderQuery.createdAt.$gte = start;
        if (end) orderQuery.createdAt.$lte = end;
    }

    const orders = await Order.find(
        orderQuery,
        {
            order_taken_by: 1,
            createdAt: 1,
            status: 1
        }
    ).lean();

    // Helper to find matching key from Sheet Agents ONLY
    const findMatchingKey = (orderAgentNorm) => {
        // Direct match
        if (statsMap[orderAgentNorm]) return orderAgentNorm;

        // Partial / Prefix / Contains match with existing sheet agents
        for (const key of Object.keys(statsMap)) {
            if (key === "unknown") continue;

            // Substring check (e.g. "parveen" vs "parveen jahan")
            if (key.includes(orderAgentNorm) || orderAgentNorm.includes(key)) {
                return key;
            }
        }
        return null; // Match nahi mila
    };

    // 5. Count Orders ONLY for agents present in statsMap (Leads Sheet)
    for (const order of orders) {
        const rawAgent = String(order.order_taken_by || "").trim();
        if (!rawAgent) continue;

        const orderAgentNorm = normalize(rawAgent);
        const matchingKey = findMatchingKey(orderAgentNorm);

        // AGAR LEADS SHEET ME BUCKET MILI TABHI MATCH KARO, WARNA IGNORE KARO
        if (matchingKey && statsMap[matchingKey]) {
            statsMap[matchingKey].orderConfirmed++;
        }
    }

    // 6. Format Response
    const list = Object.values(statsMap).map((data) => {
        const conversionRatio = data.totalLeadsAssigned > 0
            ? ((data.orderConfirmed / data.totalLeadsAssigned) * 100).toFixed(2)
            : "0.00";
        return {
            name: data.displayName,
            totalLeadsAssigned: data.totalLeadsAssigned,
            orderConfirmed: data.orderConfirmed,
            eventDetailsCount: data.eventDetailsCount,
            orderSummaryCount: data.orderSummaryCount,
            conversionRatio: `${conversionRatio}%`,
            eventDateCount: data.eventDateCount,
        };
    });

    list.sort((a, b) => b.totalLeadsAssigned - a.totalLeadsAssigned);

    return { totalLeads: leads.length, list };
};

router.get("/agent-analytics", async (req, res) => {
    try {
        const {
            startDate,
            endDate
        } = req.query;
        const analyticsData =
            await fetchAgentAnalyticsFast(
                "agentName",
                startDate,
                endDate
            );
        return res.status(200).json({
            error: false,
            message:
                "Agent analytics fetched successfully",
            totalLeads:
                analyticsData.totalLeads,
            data:
                analyticsData.list
        });
    } catch (error) {
        console.error(
            "Error fetching agent analytics:",
            error
        );
        return res.status(500).json({
            error: true,
            message:
                "Server error fetching agent analytics",
            details:
                error.message
        });
    }
}
);

router.get("/source-analytics", async (req, res) => {
    try {
        const { startDate, endDate, sources, source } = req.query;


        const selectedSources = sources || source;



        const analyticsData = await fetchAnalyticsFast(
            "source",
            startDate,
            endDate,
            selectedSources,
        );

        return res.status(200).json({
            error: false,
            message: "Source analytics fetched successfully",
            totalLeads: analyticsData.totalLeads,
            data: analyticsData.list
        });

    } catch (error) {
        console.error(
            "Error fetching source analytics:",
            error
        );

        return res.status(500).json({
            error: true,
            message: "Server error fetching source analytics",
            details: error.message
        });
    }
});

router.get("/admin-leads", async (req, res) => {
    try {
        const {
            page = 1,
            limit = 10,
            name = "",
            phoneNumber = "",
            source = "",
            sources = "",
            startDate,
            endDate,
            startEventDate,
            endEventDate
        } = req.query;

        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
        const skip = (currentPage - 1) * pageLimit;

        const escapeRegex = (value) =>
            String(value).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        const query = {
            phoneNumber: {
                $exists: true,
                $nin: ["", "SYNC_TRACKER_ROW"]
            },
            agentName: {
                $ne: "SYSTEM_TRACKER"
            },
            source: {
                $ne: "SYSTEM_TRACKER"
            }
        };

        if (String(name).trim()) {
            query.agentName = {
                $regex: escapeRegex(name),
                $options: "i"
            };
        }

        if (String(phoneNumber).trim()) {
            query.phoneNumber = {
                $exists: true,
                $nin: ["", "SYNC_TRACKER_ROW"],
                $regex: escapeRegex(phoneNumber),
                $options: "i"
            };
        }

        if (String(sources).trim()) {
            const selectedSourceList = String(sources)
                .split("|")
                .map((item) => item.trim())
                .filter(Boolean);

            if (selectedSourceList.length > 0) {
                query.source = {
                    $nin: ["SYSTEM_TRACKER"],
                    $in: selectedSourceList.map(
                        (item) => new RegExp(
                            `^${escapeRegex(item)}$`,
                            "i"
                        )
                    )
                };
            }
        } else if (String(source).trim()) {
            query.source = {
                $ne: "SYSTEM_TRACKER",
                $regex: escapeRegex(source),
                $options: "i"
            };
        }

        const parseDate = (value, endOfDay = false) => {
            if (!value) return null;

            if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
                return undefined;
            }

            const date = new Date(
                `${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`
            );

            if (
                isNaN(date.getTime()) ||
                date.toISOString().slice(0, 10) !== value
            ) {
                return undefined;
            }

            return date;
        };

        const start = parseDate(startDate);
        const end = parseDate(endDate, true);
        const eventStart = parseDate(startEventDate);
        const eventEnd = parseDate(endEventDate, true);

        if (
            start === undefined ||
            end === undefined ||
            eventStart === undefined ||
            eventEnd === undefined
        ) {
            return res.status(400).json({
                error: true,
                message: "Invalid date. Use YYYY-MM-DD."
            });
        }

        if (start && end && start > end) {
            return res.status(400).json({
                error: true,
                message: "startDate cannot be after endDate."
            });
        }

        if (eventStart && eventEnd && eventStart > eventEnd) {
            return res.status(400).json({
                error: true,
                message: "startEventDate cannot be after endEventDate."
            });
        }

        const pipeline = [
            { $match: query }
        ];

        // Convert date strings from DD/MM/YYYY into MongoDB dates
        pipeline.push({
            $addFields: {
                parsedLeadDate: {
                    $dateFromString: {
                        dateString: "$date",
                        format: "%d/%m/%Y",
                        onError: null,
                        onNull: null
                    }
                },
                parsedEventDate: {
                    $dateFromString: {
                        dateString: "$eventDate",
                        format: "%d/%m/%Y",
                        onError: null,
                        onNull: null
                    }
                }
            }
        });
        if (start || end || eventStart || eventEnd) {

            if (start || end || eventStart || eventEnd) {
                const dateConditions = {};

                if (start || end) {
                    dateConditions.parsedLeadDate = {};

                    if (start) dateConditions.parsedLeadDate.$gte = start;
                    if (end) dateConditions.parsedLeadDate.$lte = end;
                }

                if (eventStart || eventEnd) {
                    dateConditions.parsedEventDate = {};

                    if (eventStart) dateConditions.parsedEventDate.$gte = eventStart;
                    if (eventEnd) dateConditions.parsedEventDate.$lte = eventEnd;
                }

                pipeline.push({ $match: dateConditions });
            }

        // Pagination and count
        pipeline.push({
            $facet: {
                data: [
                    { $sort: { parsedLeadDate: -1, _id: -1 } },
                    { $skip: skip },
                    { $limit: pageLimit },
                    {
                        $project: {
                            phoneNumber: 1,
                            agentName: 1,
                            source: 1,
                            date: 1,
                            eventDate: 1,
                            orderSummary: 1,
                            eventDetails: 1,
                        }
                    }
                ],
                total: [
                    { $count: "count" }
                ]
            }
        });

        const [result] = await Lead.aggregate(pipeline);

        const leads = result?.data || [];
        const totalRecords = result?.total?.[0]?.count || 0;

        const sanitizePhone = (phone) => {
            const cleaned = String(phone || "").replace(/\D/g, "");
            return cleaned.length >= 10
                ? cleaned.slice(-10)
                : cleaned;
        };

        const leadPhones = [
            ...new Set(
                leads
                    .map((lead) => sanitizePhone(lead.phoneNumber))
                    .filter(Boolean)
            )
        ];

        const orderedPhones = new Set();

        if (leadPhones.length > 0) {
            const leadPhoneSet = new Set(leadPhones);

            const matchingOrders = await Order.find({
                status: 1,
                phone_no: {
                    $exists: true,
                    $nin: ["", null]
                }
            })
                .select("phone_no")
                .lean();

            for (const order of matchingOrders) {
                const orderPhone = sanitizePhone(order.phone_no);

                if (orderPhone && leadPhoneSet.has(orderPhone)) {
                    orderedPhones.add(orderPhone);
                }
            }
        }

        const data = leads.map((lead) => {
            const phone = sanitizePhone(lead.phoneNumber);

            return {
                ...lead,
                orderStatus:
                    phone && orderedPhones.has(phone) ? "Yes" : "No"
            };
        });

        const totalPages = Math.ceil(totalRecords / pageLimit);

        return res.status(200).json({
            error: false,
            message: "Leads fetched successfully",
            pagination: {
                currentPage,
                limit: pageLimit,
                totalRecords,
                totalPages,
                hasNextPage: currentPage < totalPages,
                hasPrevPage: currentPage > 1
            },
            data
        });
    }} catch (error) {
        console.error("Error fetching leads:", error);


        return res.status(500).json({
            error: true,
            message: "Server error fetching leads",
            details: error.message
        });
    }
});

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

router.get('/leads', async (req, res) => {
    try {
        const agentName = req.query.agent_name || req.query.agentName;
        const search = (req.query.search || '').toString().trim().slice(0, 50);

        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
        const skip = (page - 1) * limit;

        const and = [
            {
                $or: [
                    { phone: { $nin: [null, ''] } },
                    { phoneNumber: { $nin: [null, ''] } },
                ]
            },
        ];

        if (agentName && agentName !== 'null' && agentName !== 'undefined') {
            and.push({
                agentName: {
                    $regex: `^${escapeRegex(agentName.trim())}$`,
                    $options: 'i',
                },
            });
        }

        if (search) {
            const rx = new RegExp(escapeRegex(search), 'i');
            const or = [{ name: rx }, { agentName: rx }];

            const digits = search.replace(/\D/g, '');
            if (digits.length >= 3) {
                const drx = new RegExp(digits.split('').join('\\D*'));
                or.push({ phone: drx }, { phoneNumber: drx });
            }
            and.push({ $or: or });
        }

        const query = { $and: and };

        const [totalLeads, leads] = await Promise.all([
            Lead.countDocuments(query),
            Lead.find(query)
                .sort({ date: -1, _id: -1 })
                .skip(skip)
                .limit(limit)
                .select('name agentName phone phoneNumber status source agent_phone date')
                .lean(),
        ]);

        const leadIds = leads.map((l) => l._id);

        const allLogs = leadIds.length
            ? await CallLog.find({ lead_id: { $in: leadIds } })
                .select('lead_id client_call_id started_at duration_seconds status direction')
                .sort({ started_at: -1 })
                .lean()
            : [];

        const logsByLead = {};
        for (const log of allLogs) {
            const key = log.lead_id.toString();
            (logsByLead[key] ||= []).push(log);
        }

        const data = leads.map((lead) => ({
            id: lead._id.toString(),
            name: lead.name || lead.agentName || '',
            phone: lead.phone || lead.phoneNumber || '',
            status: lead.status,
            source: lead.source,
            date: lead.date,
            agent_phone: lead.agent_phone,
            agentName: lead.agentName || '',
            call_logs: (logsByLead[lead._id.toString()] || []).map((log) => ({
                id: log._id.toString(),
                client_call_id: log.client_call_id,
                started_at: log.started_at,
                duration_seconds: log.duration_seconds,
                status: log.status,
                direction: log.direction,
            })),
        }));

        const totalPages = Math.ceil(totalLeads / limit);

        res.set('Cache-Control', 'no-store');
        return res.status(200).json({
            data,
            pagination: {
                currentPage: page,
                perPage: limit,
                totalItems: totalLeads,
                totalPages,
                hasNextPage: page < totalPages,
                hasPrevPage: page > 1,
            },
        });
    } catch (error) {
        console.error('Error fetching leads:', error);
        return res.status(500).json({ message: 'Internal server error' });
    }
});


router.post('/call-logs', async (req, res) => {
    try {
        const {
            client_call_id,
            agent_id,
            agent_phone,
            lead_id,
            phone,
            direction,
            status,
            started_at,
            ended_at,
            duration_seconds,
            placed_from_app,
            sim
        } = req.body;

        const existingLog = await CallLog.findOne({ client_call_id });
        if (existingLog) {
            return res.status(409).json({ message: 'Call log already exists' });
        }

        const newCallLog = new CallLog({
            client_call_id,
            agent_id,
            agent_phone,
            lead_id,
            phone,
            direction,
            status,
            started_at,
            ended_at,
            duration_seconds,
            placed_from_app,
            sim
        });

        await newCallLog.save();

        return res.status(201).json({
            success: true,
            message: 'Call log saved successfully',
            data: newCallLog
        });

    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({ message: 'Duplicate client_call_id' });
        }
        console.error('Error saving call log:', error);
        return res.status(500).json({ message: 'Internal server error' });
    }
});


router.get('/agents', async (req, res) => {
    try {
        const rows = await Lead.aggregate([
            {
                $match: {
                    agentName: { $nin: [null, ''] },
                },
            },
            {
                $addFields: {
                    normalizedName: {
                        $toLower: {
                            $trim: { input: '$agentName' },
                        },
                    },
                },
            },
            {
                $group: {
                    _id: '$normalizedName',
                    name: { $first: { $trim: { input: '$agentName' } } },
                },
            },
            { $sort: { name: 1 } },
        ]);
        return res.status(200).json({
            data: rows.map((r) => ({
                name: r.name,
            })),
        });
    } catch (error) {
        console.error('Error fetching agents:', error);
        return res.status(500).json({
            message: 'Internal server error',
        });
    }
});


router.get("/unique-sources", async (req, res) => {
    try {
        const sources = await Lead.aggregate([
            {
                $match: {
                    source: { $exists: true, $ne: null, $ne: "" },
                },
            },
            {
                $group: {
                    _id: { $trim: { input: "$source" } },
                },
            },
            {
                $match: {
                    _id: { $ne: "" },
                },
            },
            {
                $sort: { _id: 1 },
            },
            {
                $project: {
                    _id: 0,
                    name: "$_id",
                },
            },
        ]);

        return res.status(200).json({
            error: false,
            data: sources,
        });
    } catch (error) {
        console.error("Unique sources error:", error);
        return res.status(500).json({
            error: true,
            message: "Failed to fetch unique sources",
        });
    }
});

router.get("/reports/dashboard", async (req, res) => {
    try {
        const { from, to } = req.query;

        const getDayTimestamp = (value) => {
            if (!value) return null;
            const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value).trim());
            if (!m) return null;

            const year = Number(m[1]);
            const month = Number(m[2]);
            const day = Number(m[3]);

            const ts = Date.UTC(year, month - 1, day);
            const d = new Date(ts);

            if (
                d.getUTCFullYear() !== year ||
                d.getUTCMonth() !== month - 1 ||
                d.getUTCDate() !== day
            ) {
                return null;
            }
            return ts;
        };

        const parseLeadDate = (value) => {
            if (!value) return null;
            const parts = String(value).trim().split("/");
            if (parts.length !== 3) return null;

            const [day, month, year] = parts.map(Number);
            if (!day || !month || !year) return null;

            const ts = Date.UTC(year, month - 1, day);
            const d = new Date(ts);

            if (
                d.getUTCDate() !== day ||
                d.getUTCMonth() !== month - 1 ||
                d.getUTCFullYear() !== year
            ) {
                return null;
            }
            return ts;
        };

        const normalizePhone = (value) =>
            String(value || "").replace(/\D/g, "").slice(-10);

        // ---------- validate dates ----------
        const fromTs = from ? getDayTimestamp(from) : null;
        const toTs = to ? getDayTimestamp(to) : null;

        if (from && fromTs === null) {
            return res.status(400).json({
                success: false,
                message: "Invalid from date. Use YYYY-MM-DD.",
            });
        }
        if (to && toTs === null) {
            return res.status(400).json({
                success: false,
                message: "Invalid to date. Use YYYY-MM-DD.",
            });
        }
        if (fromTs !== null && toTs !== null && fromTs > toTs) {
            return res.status(400).json({
                success: false,
                message: "'from' date cannot be after 'to' date.",
            });
        }

        const start = fromTs !== null ? fromTs : -Infinity;
        const end = toTs !== null ? toTs + 24 * 60 * 60 * 1000 - 1 : Infinity;

        const [teams, allLeads] = await Promise.all([
            Team.find().lean(),
            Lead.find(
                {
                    phoneNumber: { $exists: true, $nin: ["", "SYNC_TRACKER_ROW"] },
                    agentName: { $ne: "SYSTEM_TRACKER" },
                    source: { $ne: "SYSTEM_TRACKER" },
                },
                {
                    phoneNumber: 1,
                    agentName: 1,
                    agent_phone: 1,
                    source: 1,
                    date: 1,
                    eventDate: 1,
                    orderSummary: 1,
                    eventDetails: 1,
                    createdAt: 1,
                }
            ).lean(),
        ]);

        const leads = allLeads.filter((lead) => {
            if (!from && !to) return true;

            const ts = parseLeadDate(lead.date);
            if (ts === null) return false;
            if (ts < start) return false;
            if (ts > end) return false;
            return true;
        });

        const teamByPhone = new Map();
        teams.forEach((t) => {
            const p = normalizePhone(t.number);
            if (p) teamByPhone.set(p, t);
        });

        const leadIds = leads.map((l) => l._id);

        const callLogs = leadIds.length
            ? await CallLog.find({ lead_id: { $in: leadIds } }).lean()
            : [];

        const callsByLead = new Map();
        callLogs.forEach((call) => {
            const key = String(call.lead_id);
            if (!callsByLead.has(key)) callsByLead.set(key, []);
            callsByLead.get(key).push(call);
        });

        const leadPhoneSet = new Set(
            leads.map((l) => normalizePhone(l.phoneNumber)).filter(Boolean)
        );

        const convertedPhones = new Set();

        if (leadPhoneSet.size > 0) {
            const orders = await Order.find({
                status: 1,
                phone_no: { $exists: true, $nin: ["", null] },
            })
                .select("phone_no")
                .lean();

            for (const o of orders) {
                const p = normalizePhone(o.phone_no);
                if (p && leadPhoneSet.has(p)) convertedPhones.add(p);
            }
        }

        const data = leads.map((lead) => {
            const phone = normalizePhone(lead.phoneNumber);
            const leadAgent = teamByPhone.get(normalizePhone(lead.agent_phone));

            const createdAt = new Date(lead.createdAt).toISOString();

            const leadCalls = callsByLead.get(String(lead._id)) || [];

            return {
                id: String(lead._id),
                name: lead.phoneNumber || "Unknown",
                phone: lead.phoneNumber || "",
                source: lead.source || "Unknown",
                status: convertedPhones.has(phone) ? "Converted" : "",
                created_at: createdAt,
                lead_date: lead.date || "",

                assigned_agent_id: leadAgent ? String(leadAgent._id) : undefined,
                assigned_agent_name: leadAgent?.name || lead.agentName || undefined,

                event_date: lead.eventDate || "",
                order_summary: lead.orderSummary || "",
                event_details: lead.eventDetails || "",

                call_logs: leadCalls.map((c) => {
                    const callAgent = teamByPhone.get(normalizePhone(c.agent_phone));

                    return {
                        id: String(c._id),
                        client_call_id: c.client_call_id,
                        agent_id: callAgent ? String(callAgent._id) : c.agent_id,
                        agent_name: callAgent?.name,
                        started_at: c.started_at,
                        ended_at: c.ended_at,
                        duration_seconds: c.duration_seconds,
                        status: c.status,
                        direction: c.direction,
                        placed_from_app: c.placed_from_app,
                    };
                }),
            };
        });

        const agents = teams.map((t) => ({
            id: String(t._id),
            name: t.name,
            phone: String(t.number || ""),
        }));

        return res.status(200).json({
            success: true,
            total: data.length,
            agents,
            data,
        });
    } catch (error) {
        console.error("Reports dashboard API error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch dashboard reports.",
            error: error.message,
        });
    }
});






// 1. ADD / CREATE LEAD API
router.post('/upsert-customer-lead', async (req, res) => {
    try {
        const {
            "customerNumber": customerPhone,
            "agentName": agentName,
            "source": source,
            "customerCreatedDate": customerCreatedDate,
            "funnelStage": funnelStage
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({ success: false, message: "Customer Phone no. is required" });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);

        const agentPhone = sanitizePhone(await getAgentPhone(agentName));

        const lead = await upsertLead(
            { phoneNumber: sanitizedPhone },
            {
                $set: {
                    phoneNumber: sanitizedPhone,
                    agentName: agentName,
                    source: source,
                    date: customerCreatedDate,
                    agent_phone: agentPhone,
                    funnelStage: funnelStage,
                }
            }
        );

        res.status(200).json({
            success: true,
            message: "Lead processed successfully (Updated if existed, Created if new)",
            data: lead
        });

    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});


router.post('/upsert-order-summary', async (req, res) => {
    try {
        const {
            "customerNumber": customerPhone,
            "orderSummaryStatus": orderSummaryStatus
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({ success: false, message: "Customer Phone no. is required" });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);

        const lead = await upsertLead(
            { phoneNumber: sanitizedPhone },
            {
                $set: {
                    phoneNumber: sanitizedPhone,
                    orderSummary: orderSummaryStatus,
                    order_summary_at: new Date(),
                }
            }
        );

        res.status(200).json({
            success: true,
            message: "Order summary status processed successfully (Updated if existed, Created if new)",
            data: lead
        });

    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});


router.post('/upsert-event-agent-details', async (req, res) => {
    try {
        const {
            customerPhone,
            eventDate,
            agentNo,
            customerCreatedDate
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({ success: false, message: "customerPhone is required" });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);
        const sanitizedAgentPhone = sanitizePhone(agentNo);

        const lead = await upsertLead(
            { phoneNumber: sanitizedPhone },
            {
                $set: {
                    phoneNumber: sanitizedPhone,
                    eventDate: eventDate,
                    agent_phone: sanitizedAgentPhone,
                    date: customerCreatedDate,
                    event_date_at: new Date(),
                }
            }
        );

        res.status(200).json({
            success: true,
            message: "Details processed successfully (Updated if existed, Created if new)",
            data: lead
        });

    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});


router.post('/upsert-order-details', async (req, res) => {
    try {
        const {
            customerPhone,
            orderDetails
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({ success: false, message: "customerPhone is required" });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);

        const lead = await upsertLead(
            { phoneNumber: sanitizedPhone },
            {
                $set: {
                    phoneNumber: sanitizedPhone,
                    eventDetails: orderDetails,
                    event_details_at: new Date(),
                }
            }
        );

        res.status(200).json({
            success: true,
            message: "Order details processed successfully (Updated if existed, Created if new)",
            data: lead
        });

    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

const assignmentQueues = new Map();

async function runInRoleQueue(role, task) {
    const previous = assignmentQueues.get(role) || Promise.resolve();

    const current = previous.catch(() => { }).then(task);

    assignmentQueues.set(role, current);

    try {
        return await current;
    } finally {
        if (assignmentQueues.get(role) === current) {
            assignmentQueues.delete(role);
        }
    }
}

async function assignLeadWithDoubleTick({
    customerPhone,
    role,
    leadFields
}) {
    return runInRoleQueue(role, async () => {

        // STEP 1: Check existing lead
        const existingLead = await Lead.findOne({
            phoneNumber: customerPhone
        })
            .select("agentName agent_phone")
            .lean();

        const {
            assignedThroughApi,
            ...otherLeadFields
        } = leadFields;

        const setFields = {
            phoneNumber: customerPhone,
            ...otherLeadFields
        };

        // STEP 2: Agent already assigned hai
        if (existingLead?.agent_phone || existingLead?.agentName) {

            const lead = await Lead.findOneAndUpdate(
                { phoneNumber: customerPhone },
                {
                    $set: {
                        ...setFields,
                        assignmentReason: "AGENT_ALREADY_ASSIGNED"
                    }
                },
                { new: true }
            );

            return {
                lead,
                assignment: {
                    assigned: true,
                    role,
                    reason: "AGENT_ALREADY_ASSIGNED",
                    agentName: existingLead.agentName,
                    agent_phone: existingLead.agent_phone
                }
            };
        }

        // STEP 3: Available agent find karo
        let assignment = {
            assigned: false,
            role,
            reason: "NO_AVAILABLE_AGENT_TODAY"
        };

        const availableAgents = await getAvailableAgents(role);

        const selectedAgent = availableAgents.length
            ? await pickNextAgentByRoundRobin(role, availableAgents)
            : null;

        // STEP 4: Agent available nahi hai
        if (!selectedAgent) {

            setFields.assignmentReason = "NO_AVAILABLE_AGENT_TODAY";

        } else {

            const payload = {
                customerPhoneNumber: toDoubleTickPhone(customerPhone),
                assignedUserPhoneNumber: toDoubleTickPhone(selectedAgent.number),
                reassign: false
            };

            if (process.env.DOUBLETICK_WABA_NUMBER) {
                payload.wabaNumber = toDoubleTickPhone(
                    process.env.DOUBLETICK_WABA_NUMBER
                );
            }

            let dtResult = null;

            // STEP 5: DoubleTick API
            try {
                dtResult = await axios.post(
                    "https://public.doubletick.io/team-member/assign",
                    payload,
                    {
                        headers: {
                            accept: "application/json",
                            "content-type": "application/json",
                            Authorization: process.env.DOUBLETICK_API_KEY
                        },
                        timeout: 10000
                    }
                );

            } catch (dtError) {

                const errorMessage =
                    dtError.response?.data || dtError.message;

                setFields.assignmentReason =
                    typeof errorMessage === "string"
                        ? errorMessage
                        : JSON.stringify(errorMessage);

                assignment = {
                    assigned: false,
                    role,
                    reason: "DOUBLE_TICK_ASSIGNMENT_FAILED",
                    assignmentReason: setFields.assignmentReason,
                    agentName: selectedAgent.name,
                    error: errorMessage
                };

                console.error(
                    "DoubleTick assignment failed:",
                    errorMessage
                );
            }

            // STEP 6: DT success
            if (dtResult) {

                await markRoundRobinSuccess(role);
                setFields.assignedThroughApi = assignedThroughApi;

                setFields.agentName = selectedAgent.name;
                setFields.agent_phone = normalizeAgentPhone(
                    selectedAgent.number
                );
                setFields.assignedAt = new Date();

                setFields.assignmentReason = "AGENT_ASSIGNED";

                assignment = {
                    assigned: true,
                    role,
                    reason: "AGENT_ASSIGNED",
                    agentName: selectedAgent.name,
                    agent_phone: setFields.agent_phone,
                    doubleTickResponse: dtResult.data
                };
            }
        }

        // STEP 7: Save lead
        const lead = await upsertLead(
            { phoneNumber: customerPhone },
            { $set: setFields }
        );

        return { lead, assignment };
    });
}

function resolveLeadType({ isInstaGramLead, source }) {
    if (
        isInstaGramLead === true ||
        isInstaGramLead === "true"
    ) {
        return "instagram";
    }

    if (source == "Website login users") {
        return "websiteLoginUser";
    }

    return "other";
}

function getTodayIST() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        weekday: "long",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).formatToParts(new Date());

    const values = {};

    parts.forEach(part => {
        values[part.type] = part.value;
    });

    return {
        dateStr: `${values.year}-${values.month}-${values.day}`,
        dayName: values.weekday.toLowerCase(),
        currentMinutes:
            Number(values.hour) * 60 + Number(values.minute)
    };
}

function isAgentAvailableToday(
    agent,
    attendance,
    dateStr,
    dayName,
    currentMinutes
) {

    if (!agent.isActive || agent.isPause) {
        return { ok: false, reason: "inactiveOrPaused" };
    }

    if (
        agent.weekOff &&
        agent.weekOff.trim().toLowerCase() === dayName
    ) {
        return { ok: false, reason: "weekOff" };
    }

    const matchedPeriod = (agent.inactivePeriods || []).find(period => {
        return period?.from &&
            period.from <= dateStr &&
            (!period.to || period.to >= dateStr);
    });

    if (matchedPeriod) {
        return { ok: false, reason: "inactivePeriod" };
    }

    if (!attendance) {
        return { ok: true, reason: "available" };
    }

    if (["Absent", "Holiday"].includes(attendance.status)) {
        return {
            ok: false,
            reason: `attendance:${attendance.status}`
        };
    }

    if (attendance.status === "Leave") {

        if (attendance.leaveType === "Full Day") {
            return { ok: false, reason: "fullDayLeave" };
        }

        if (attendance.leaveType === "Half Day") {

            const reason = String(attendance.reason || "");

            const session =
                attendance.halfDaySession ||
                reason.match(/First Half|Second Half/i)?.[0] ||
                "";

            if (/First Half/i.test(session)) {

                if (currentMinutes < 12 * 60) {
                    return {
                        ok: false,
                        reason: "firstHalfLeave"
                    };
                }

                return { ok: true, reason: "availableAfterFirstHalf" };
            }

            if (/Second Half/i.test(session)) {

                if (currentMinutes >= 12 * 60) {
                    return {
                        ok: false,
                        reason: "secondHalfLeave"
                    };
                }

                return { ok: true, reason: "availableBeforeSecondHalf" };
            }

            return {
                ok: false,
                reason: "halfDaySessionMissing"
            };
        }

        return { ok: false, reason: "unknownLeaveType" };
    }

    return { ok: true, reason: "available" };
}

async function getAvailableAgents(role = "eventPlanner") {

    const { dateStr, dayName, currentMinutes } = getTodayIST();

    const agents = await Team.find({
        role: role,
        isActive: true,
        isPause: { $ne: true },
        number: { $gt: 0 }
    })
        .sort({ _id: 1 })
        .lean();

    if (!agents.length) {
        console.log("[RR-Assign] No active agents found.");
        return [];
    }

    const leaves = await Attendance.find({
        memberId: { $in: agents.map(a => a._id) },
        date: dateStr,
        status: { $in: ["Absent", "Leave", "Holiday"] }
    })
        .select("memberId status leaveType halfDaySession reason updatedAt")
        .sort({ updatedAt: -1 })
        .lean();

    const attendanceMap = new Map();

    leaves.forEach(leave => {
        const id = String(leave.memberId);

        if (!attendanceMap.has(id)) {
            attendanceMap.set(id, leave);
        }
    });

    const skipped = [];

    const available = agents.filter(agent => {

        const attendance = attendanceMap.get(String(agent._id));

        const check = isAgentAvailableToday(
            agent,
            attendance,
            dateStr,
            dayName,
            currentMinutes
        );

        if (!check.ok) {

            skipped.push({
                name: agent.name,
                number: agent.number,
                reason: check.reason
            });

            return false;
        }

        return true;
    });

    console.log(
        `[RR-Assign] ${dateStr} ${dayName} ${Math.floor(currentMinutes / 60)}:${String(currentMinutes % 60).padStart(2, "0")}`,
        {
            totalActive: agents.length,
            available: available.length,
            filteredAvailableAgents: available.map(a => ({
                name: a.name,
                number: a.number
            })),
            skippedAgents: skipped
        }
    );

    return available;
}


function normalizeAgentPhone(phone) {
    return String(phone || "")
        .replace(/\D/g, "")
        .slice(-10);
}

async function pickNextAgentByRoundRobin(role, availableAgents) {
    if (!availableAgents.length) return null;

    const rotation = await LeadRotation.findOne({ role }).lean();

    if (!rotation) {
        throw new Error(`Rotation document not found for role: ${role}`);
    }

    const index = rotation.counter % availableAgents.length;

    return availableAgents[index];
}

async function markRoundRobinSuccess(role) {
    const rotation = await LeadRotation.findOneAndUpdate(
        { role },
        { $inc: { counter: 1 } },
        { new: true }
    );

    if (!rotation) {
        throw new Error(`Rotation document not found for role: ${role}`);
    }

    return rotation;
}

function toDoubleTickPhone(phone) {
    const digits = String(phone || "").replace(/\D/g, "");
    if (!digits) return "";
    return digits.length === 10 ? `91${digits}` : digits;
}


async function createOrAssignLeadOnly({ customerPhone, role = "dtOwner", fromCapsule = false, fromWonderland = false, fromWonderlandInternational = false, }) {
    const log = (...args) => console.log(
        `[Lead-Assign][${customerPhone}][${new Date().toISOString()}]`,
        ...args
    );

    try {
        log("STEP 1: Function started", { customerPhone, role });

        const phoneNumber = sanitizePhone(customerPhone);

        log("STEP 2: Normalized phone", phoneNumber);

        if (!phoneNumber) {
            log("STOP: Invalid phone number");
            return { skipped: true, reason: "INVALID_PHONE" };
        }

        return await runInRoleQueue(role, async () => {
            log("STEP 3: Entered role queue");

            const existingLead = await Lead.findOne({ phoneNumber })
                .select("agentName agent_phone source")
                .lean();

            log("STEP 4: Existing lead check", existingLead);

            const setFields = { phoneNumber };

            if (!existingLead?.source) {
                let newSource = null;

                if (
                    fromWonderland === true ||
                    fromWonderlandInternational === true
                ) {
                    newSource = "Smart invitation login users";

                } else if (fromCapsule === true) {
                    newSource = "Event capsule login users";

                } else {
                    const existingUser = await UserModel.findOne({
                        phone: customerPhone,
                    }).select("_id").lean();

                    if (existingUser) {
                        newSource = "Website login users";
                    }
                }

                if (newSource) {
                    setFields.source = newSource;

                    log("Updating missing Lead source", newSource);

                    if (existingLead) {
                        const sourceUpdateResult = await Lead.updateOne(
                            {
                                phoneNumber,
                                $or: [
                                    { source: { $exists: false } },
                                    { source: null },
                                    { source: "" },
                                ],
                            },
                            {
                                $set: { source: newSource },
                            }
                        );

                        log("Source update result", {
                            matchedCount: sourceUpdateResult.matchedCount,
                            modifiedCount: sourceUpdateResult.modifiedCount,
                            newSource,
                        });

                        const updatedLead = await Lead.findOne({ phoneNumber })
                            .select("phoneNumber source")
                            .lean();

                        log("Source after DB update", updatedLead);
                    }
                }
            } else {
                log("Existing source preserved", existingLead.source);
            }

            if (existingLead?.agent_phone || existingLead?.agentName) {
                log("STOP: Agent already assigned", existingLead);

                return {
                    skipped: true,
                    reason: "AGENT_ALREADY_ASSIGNED",
                    lead: existingLead,
                };
            }

            log("STEP 5: Checking available agents");

            const availableAgents = await getAvailableAgents(role);

            log("STEP 6: Available agents", {
                count: availableAgents.length,
                agents: availableAgents.map(a => ({
                    name: a.name,
                    number: a.number,
                })),
            });

            const selectedAgent = availableAgents.length
                ? await pickNextAgentByRoundRobin(role, availableAgents)
                : null;

            if (!selectedAgent) {
                log("STEP 8: No available agent");

                if (!existingLead) {
                    log("Creating lead without agent");

                    const lead = await Lead.create(setFields);

                    log("Lead created without agent", lead._id);
                } else {
                    log("Lead already exists; not creating duplicate");
                }

                return {
                    assigned: false,
                    reason: "NO_AVAILABLE_AGENT_TODAY",
                };
            }

            const payload = {
                customerPhoneNumber: toDoubleTickPhone(phoneNumber),
                assignedUserPhoneNumber: toDoubleTickPhone(selectedAgent.number),
                reassign: false,
            };

            if (process.env.DOUBLETICK_WABA_NUMBER) {
                payload.wabaNumber = toDoubleTickPhone(
                    process.env.DOUBLETICK_WABA_NUMBER
                );
            }

            log("STEP 8: Calling DoubleTick", {
                customerPhoneNumber: payload.customerPhoneNumber,
                assignedUserPhoneNumber: payload.assignedUserPhoneNumber,
                reassign: payload.reassign,
            });

            let dtResult = null;

            const callDoubleTick = async (reassign) => {
                const requestPayload = {
                    ...payload,
                    reassign,
                };

                log("Calling DoubleTick", requestPayload);

                const response = await axios.post(
                    "https://public.doubletick.io/team-member/assign",
                    requestPayload,
                    {
                        headers: {
                            accept: "application/json",
                            "content-type": "application/json",
                            Authorization: process.env.DOUBLETICK_API_KEY,
                        },
                        timeout: 10000,
                    }
                );

                log("DoubleTick response", response.data);

                return response.data;
            };

            // Check only Team existence and isActive
            const verifyDtAgent = async (data) => {
                const responsePhone = normalizeAgentPhone(data?.phone);

                if (!responsePhone) {
                    log("Invalid phone received from DoubleTick", data);
                    return null;
                }

                // Fetch Team records without pause/weekOff/availability filters
                const teamMembers = await Team.find({})
                    .select("name number isActive")
                    .lean();

                const teamAgent = teamMembers.find(
                    agent =>
                        normalizeAgentPhone(agent.number) === responsePhone
                );

                if (!teamAgent) {
                    log("DT agent does not exist in Team", {
                        responsePhone,
                    });
                    return null;
                }

                if (teamAgent.isActive !== true) {
                    log("DT agent exists but is inactive", {
                        name: teamAgent.name,
                        phone: responsePhone,
                        isActive: teamAgent.isActive,
                    });
                    return null;
                }

                log("DT agent verified: exists and active", {
                    name: teamAgent.name,
                    phone: responsePhone,
                });

                return {
                    name: data.name || teamAgent.name,
                    phone: responsePhone,
                };
            };

            // First call: reassign false
            try {
                dtResult = await callDoubleTick(false);
            } catch (dtError) {
                log("DoubleTick first call failed", {
                    status: dtError.response?.status,
                    response: dtError.response?.data,
                    message: dtError.message,
                });

                if (!existingLead) {
                    await Lead.create(setFields);
                }

                return {
                    assigned: false,
                    reason: "DOUBLE_TICK_ASSIGNMENT_FAILED",
                };
            }

            // Verify first response
            let verifiedAgent = await verifyDtAgent(dtResult);

            // If not in Team or inactive, force reassign
            if (!verifiedAgent) {
                log("Invalid/inactive DT agent. Force reassignment started.");

                try {
                    dtResult = await callDoubleTick(true);
                    verifiedAgent = await verifyDtAgent(dtResult);

                } catch (dtError) {
                    log("DoubleTick force reassignment failed", {
                        status: dtError.response?.status,
                        response: dtError.response?.data,
                        message: dtError.message,
                    });
                }
            }

            // Still no valid agent
            if (!verifiedAgent) {
                log("No valid active Team agent after force reassignment");

                if (!existingLead) {
                    await Lead.create(setFields);
                }

                return {
                    assigned: false,
                    reason: "NO_VALID_ACTIVE_TEAM_AGENT",
                    dtResponse: dtResult,
                };
            }

            // Save actual DoubleTick response agent
            setFields.agentName = verifiedAgent.name;
            setFields.agent_phone = verifiedAgent.phone;
            setFields.assignedThroughApi = "/otp_generate";

            log("Saving verified DT agent in DB", setFields);

            const lead = existingLead
                ? await Lead.findOneAndUpdate(
                    { phoneNumber },
                    { $set: setFields },
                    { new: true }
                )
                : await Lead.create(setFields);

            await markRoundRobinSuccess(role);

            log("Lead saved successfully", {
                leadId: lead?._id,
                phoneNumber: lead?.phoneNumber,
                agentName: lead?.agentName,
                agent_phone: lead?.agent_phone,
            });

            return {
                assigned: true,
                role,
                agentName: verifiedAgent.name,
                agent_phone: verifiedAgent.phone,
                dtResponse: dtResult,
                lead,
            };
        });

    } catch (error) {
        log("FINAL ERROR: Lead assignment process failed", {
            message: error.message,
            stack: error.stack,
            response: error.response?.data,
        });

        throw error;
    }
}


router.post("/webhook/doubletick-new-lead", async (req, res) => {
    const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const startTime = Date.now();

    const {
        customerPhone,
        from,
        isCTWA = false,
        referral,
    } = req.body || {};

    const rawPhone = customerPhone || from;

    if (!rawPhone) {
        return res.status(400).json({
            success: false,
            message: "customerPhone or from is required",
        });
    }

    // 1. Pehle hi turant response bhej do (no waiting for DB / DoubleTick)
    res.status(200).json({
        success: true,
        reqId,
        message: "Webhook received, processing in background",
    });

    // 2. Baaki poora kaam background queue mein
    setImmediate(() => {
        (async () => {
            try {
                console.log(`[DT-Webhook][${reqId}] Background start`, {
                    customerPhone: rawPhone,
                    isCTWA,
                    sourceUrl: referral?.source_url || null,
                });

                const sourceUrl = String(referral?.source_url || "").toLowerCase();
                const isInstaGramLead =
                    isCTWA === true && sourceUrl.includes("instagram.com");

                const sanitizedPhone = sanitizePhone(rawPhone);

                const user = await User.findOne({
                    phone: sanitizedPhone,
                })
                    .select("fromWonderland fromCapsule fromWonderlandInternational")
                    .lean();

                const isDtOwnerLead = [
                    user?.fromWonderland,
                    user?.fromCapsule,
                    user?.fromWonderlandInternational,
                ].some((value) => value === true);

                const assignmentRole = isDtOwnerLead ? "dtOwner" : "eventPlanner";

                const result = await runInRoleQueue(assignmentRole, async () => {
                    const existingLead = await Lead.findOne({
                        phoneNumber: sanitizedPhone,
                    })
                        .select("source agentName agent_phone")
                        .lean();


                    const leadType = resolveLeadType({
                        isInstaGramLead,
                        source: existingLead?.source,
                    });

                    const setFields = {
                        phoneNumber: sanitizedPhone,
                        leadType,
                    };

                    // SOURCE LOGIC
                    if (existingLead?.source?.trim()) {
                        setFields.source = existingLead.source;

                    } else if (
                        user?.fromWonderland === true ||
                        user?.fromWonderlandInternational === true
                    ) {
                        setFields.source = "Smart invitation login users";

                    } else if (user?.fromCapsule === true) {
                        setFields.source = "Event capsule login users";

                    } else if (user) {
                        setFields.source = "Website login users";

                    } else {
                        console.log(`[DT-Webhook][${reqId}] User not found; source not available yet`);
                    }


                    if (existingLead?.agent_phone || existingLead?.agentName) {
                        setFields.assignmentReason = "AGENT_ALREADY_ASSIGNED";

                        const lead = await upsertLead(
                            { phoneNumber: sanitizedPhone },
                            { $set: setFields }
                        );

                        return {
                            lead,
                            assignment: {
                                assigned: true,
                                role: assignmentRole,
                                reason: "AGENT_ALREADY_ASSIGNED",
                                agentName: existingLead.agentName,
                                agent_phone: existingLead.agent_phone,
                            },
                        };
                    }

                    const availableAgents = await getAvailableAgents(assignmentRole);

                    const nextAgent = await pickNextAgentByRoundRobin(
                        assignmentRole,
                        availableAgents
                    );

                    let assignment = null;

                    if (!nextAgent) {
                        assignment = {
                            assigned: false,
                            reason: "NO_AVAILABLE_AGENT_TODAY",
                        };
                        setFields.assignmentReason = "NO_AVAILABLE_AGENT_TODAY";
                    } else {
                        const dtCustomerPhone = toDoubleTickPhone(sanitizedPhone);
                        const dtAgentPhone = toDoubleTickPhone(nextAgent.number);

                        const payload = {
                            customerPhoneNumber: dtCustomerPhone,
                            assignedUserPhoneNumber: dtAgentPhone,
                            reassign: false,
                        };

                        if (process.env.DOUBLETICK_WABA_NUMBER) {
                            payload.wabaNumber = toDoubleTickPhone(
                                process.env.DOUBLETICK_WABA_NUMBER
                            );
                        }

                        let dtResult;

                        try {
                            dtResult = await axios.post(
                                "https://public.doubletick.io/team-member/assign",
                                payload,
                                {
                                    headers: {
                                        accept: "application/json",
                                        "content-type": "application/json",
                                        Authorization: process.env.DOUBLETICK_API_KEY,
                                    },
                                    timeout: 10000,
                                }
                            );
                        } catch (dtError) {
                            const errDetail = dtError.response?.data || dtError.message;

                            setFields.assignmentReason =
                                typeof errDetail === "string"
                                    ? errDetail
                                    : JSON.stringify(errDetail);

                            console.error(`[DT-Webhook][${reqId}] DoubleTick failed`, {
                                status: dtError.response?.status || null,
                                error: errDetail,
                            });

                            assignment = {
                                assigned: false,
                                role: assignmentRole,
                                reason: "DOUBLE_TICK_ASSIGNMENT_FAILED",
                                assignmentReason: setFields.assignmentReason,
                                agentName: nextAgent.name,
                                error: errDetail,
                            };
                        }

                        // if (dtResult) {

                        //     console.log("DOUBLE TICK RESPONSE:", dtResult.data);

                        //     const dtAgentName = dtResult.data?.name;
                        //     const dtAgentPhone = normalizeAgentPhone(dtResult.data?.phone);

                        //     if (!dtAgentName || !dtAgentPhone) {
                        //         throw new Error("DoubleTick response does not contain valid agent details");
                        //     }

                        //     const dtAgent = availableAgents.find(
                        //         (agent) =>
                        //             normalizeAgentPhone(agent.number) === dtAgentPhone
                        //     );

                        //     const isDtAgentActive = Boolean(dtAgent);

                        //     if (isDtAgentActive) {
                        //         await markRoundRobinSuccess(assignmentRole);

                        //         setFields.assignedThroughApi = "/webhook/doubletick-new-lead";
                        //         setFields.agentName = dtAgentName;
                        //         setFields.agent_phone = dtAgentPhone;
                        //         setFields.assignedAt = new Date();
                        //         setFields.assignmentReason = "AGENT_ALREADY_ASSIGNED";
                        //     }

                        //     assignment = {
                        //         assigned: true,
                        //         role: assignmentRole,
                        //         // agentName: nextAgent.name,
                        //         // agent_phone: dtAgentPhone,
                        //         agentName: dtResult.data.name,
                        //         agent_phone: normalizeAgentPhone(dtResult.data.phone),
                        //         doubleTickResponse: dtResult.data,
                        //         assignedAt: setFields.assignedAt,
                        //         assignmentReason: setFields.assignmentReason,
                        //     };
                        // }

                        if (dtResult) {
                            console.log("DOUBLE TICK RESPONSE:", dtResult.data);

                            const getAvailableDtAgent = (data) => {
                                const phone = normalizeAgentPhone(data?.phone);

                                if (!phone) return null;

                                const teamAgent = availableAgents.find(
                                    (agent) => normalizeAgentPhone(agent.number) === phone
                                );

                                if (!teamAgent) return null;

                                return {
                                    name: data?.name || teamAgent.name,
                                    phone,
                                };
                            };

                            const saveConfirmedAgent = async (agent, reason) => {
                                setFields.assignedThroughApi = "/webhook/doubletick-new-lead";
                                setFields.agentName = agent.name;
                                setFields.agent_phone = agent.phone;
                                setFields.assignedAt = new Date();
                                setFields.assignmentReason = reason;

                                // Counter tabhi increment hoga jab selected nextAgent confirm ho.
                                if (agent.phone === normalizeAgentPhone(nextAgent.number)) {
                                    await markRoundRobinSuccess(assignmentRole);
                                }

                                assignment = {
                                    assigned: true,
                                    role: assignmentRole,
                                    reason,
                                    agentName: agent.name,
                                    agent_phone: agent.phone,
                                    assignedAt: setFields.assignedAt,
                                    doubleTickResponse: dtResult.data,
                                };
                            };

                            // STEP 1: DoubleTick se mila agent available hai ya nahi?
                            const currentDtAgent = getAvailableDtAgent(dtResult.data);

                            if (currentDtAgent) {
                                // Agent available hai, isi ko save karenge.
                                const isSelectedAgent =
                                    currentDtAgent.phone === normalizeAgentPhone(nextAgent.number);

                                await saveConfirmedAgent(
                                    currentDtAgent,
                                    isSelectedAgent
                                        ? "NEW_AGENT_ASSIGNED"
                                        : "AGENT_ALREADY_ASSIGNED"
                                );

                            } else {
                                // STEP 2: Agent Team mein nahi hai ya available nahi hai.
                                // Isliye force reassignment karenge.
                                console.log(
                                    `[DT-Webhook][${reqId}] Existing DT agent unavailable. Reassigning...`
                                );

                                try {
                                    const reassignPayload = {
                                        ...payload,
                                        reassign: true,
                                    };

                                    const reassignResult = await axios.post(
                                        "https://public.doubletick.io/team-member/assign",
                                        reassignPayload,
                                        {
                                            headers: {
                                                accept: "application/json",
                                                "content-type": "application/json",
                                                Authorization: process.env.DOUBLETICK_API_KEY,
                                            },
                                            timeout: 10000,
                                        }
                                    );

                                    console.log(
                                        "DOUBLE TICK REASSIGN RESPONSE:",
                                        reassignResult.data
                                    );

                                    const reassignedAgent = getAvailableDtAgent(
                                        reassignResult.data
                                    );

                                    if (reassignedAgent) {
                                        // Sirf confirmed aur available agent save hoga.
                                        const isSelectedAgent =
                                            reassignedAgent.phone ===
                                            normalizeAgentPhone(nextAgent.number);

                                        setFields.assignedThroughApi =
                                            "/webhook/doubletick-new-lead";
                                        setFields.agentName = reassignedAgent.name;
                                        setFields.agent_phone = reassignedAgent.phone;
                                        setFields.assignedAt = new Date();
                                        setFields.assignmentReason = "AGENT_REASSIGNED";

                                        if (isSelectedAgent) {
                                            await markRoundRobinSuccess(assignmentRole);
                                        }

                                        assignment = {
                                            assigned: true,
                                            role: assignmentRole,
                                            reason: "AGENT_REASSIGNED",
                                            agentName: reassignedAgent.name,
                                            agent_phone: reassignedAgent.phone,
                                            assignedAt: setFields.assignedAt,
                                            doubleTickResponse: reassignResult.data,
                                        };

                                    } else {
                                        // Reassign ke baad bhi valid available agent nahi mila.
                                        setFields.assignmentReason =
                                            "REASSIGNED_AGENT_NOT_AVAILABLE";

                                        assignment = {
                                            assigned: false,
                                            role: assignmentRole,
                                            reason: "REASSIGNED_AGENT_NOT_AVAILABLE",
                                            doubleTickResponse: reassignResult.data,
                                        };
                                    }

                                } catch (reassignError) {
                                    const errDetail =
                                        reassignError.response?.data || reassignError.message;

                                    setFields.assignmentReason =
                                        typeof errDetail === "string"
                                            ? errDetail
                                            : JSON.stringify(errDetail);

                                    console.error(
                                        `[DT-Webhook][${reqId}] DoubleTick reassignment failed`,
                                        {
                                            status: reassignError.response?.status || null,
                                            error: errDetail,
                                        }
                                    );

                                    assignment = {
                                        assigned: false,
                                        role: assignmentRole,
                                        reason: "DOUBLE_TICK_REASSIGNMENT_FAILED",
                                        error: errDetail,
                                    };
                                }
                            }
                        }
                    }

                    const lead = await upsertLead(
                        { phoneNumber: sanitizedPhone },
                        { $set: setFields }
                    );

                    return { assignment, lead };
                });

                console.log(`[DT-Webhook][${reqId}] Done in ${Date.now() - startTime}ms`, {
                    leadId: result?.lead?._id,
                    agentName: result?.lead?.agentName,
                    reason: result?.assignment?.reason,
                });
            } catch (error) {
                console.error(`[DT-Webhook][${reqId}] Background error`, {
                    message: error.message,
                    stack: error.stack,
                });
            }
        })();
    });
});



router.post("/assign-lead-agent", async (req, res) => {
    const reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const startTime = Date.now();

    try {
        const {
            customerPhone,
            isInstaGramLead = false,
        } = req.body;

        console.log(`[RR-Assign][${reqId}] Incoming request`, {
            customerPhone,
            isInstaGramLead,
        });

        if (!customerPhone) {
            return res.status(400).json({
                success: false,
                message: "customerPhone is required",
            });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);


        const user = await User.findOne({
            phone: sanitizedPhone
        })
            .select("fromWonderland fromCapsule fromWonderlandInternational")
            .lean();

        const isDtOwnerLead = [
            user?.fromWonderland,
            user?.fromCapsule,
            user?.fromWonderlandInternational
        ].some(value => value === true);

        const assignmentRole = isDtOwnerLead
            ? "dtOwner"
            : "eventPlanner";

        console.log(`[RR-Assign][${reqId}] Assignment role check`, {
            customerPhone: sanitizedPhone,
            isDtOwnerLead,
            assignmentRole,
            userFlags: {
                fromWonderland: user?.fromWonderland,
                fromCapsule: user?.fromCapsule,
                fromWonderlandInternational: user?.fromWonderlandInternational
            }
        });
        const result = await runInRoleQueue(assignmentRole, async () => {

            const existingLead = await Lead.findOne({
                phoneNumber: sanitizedPhone
            }).select("source agentName agent_phone").lean();

            const leadType = resolveLeadType({
                isInstaGramLead,
                source: existingLead?.source
            });

            const setFields = {
                phoneNumber: sanitizedPhone,
                leadType,
            };

            if (existingLead?.agent_phone || existingLead?.agentName) {
                setFields.assignmentReason = "AGENT_ALREADY_ASSIGNED";

                const lead = await upsertLead(
                    { phoneNumber: sanitizedPhone },
                    { $set: setFields }
                );

                return {
                    lead,
                    assignment: {
                        assigned: true,
                        role: assignmentRole,
                        reason: "AGENT_ALREADY_ASSIGNED",
                        agentName: existingLead.agentName,
                        agent_phone: existingLead.agent_phone,
                    },
                };
            }

            const availableAgents = await getAvailableAgents(assignmentRole);

            const nextAgent = await pickNextAgentByRoundRobin(
                assignmentRole,
                availableAgents
            );

            let assignment = null;

            if (!nextAgent) {
                assignment = {
                    assigned: false,
                    reason: "NO_AVAILABLE_AGENT_TODAY",
                };
                setFields.assignmentReason = "NO_AVAILABLE_AGENT_TODAY";
            } else {
                const dtCustomerPhone = toDoubleTickPhone(sanitizedPhone);
                const dtAgentPhone = toDoubleTickPhone(nextAgent.number);

                const payload = {
                    customerPhoneNumber: dtCustomerPhone,
                    assignedUserPhoneNumber: dtAgentPhone,
                    reassign: false,
                };

                if (process.env.DOUBLETICK_WABA_NUMBER) {
                    payload.wabaNumber = toDoubleTickPhone(
                        process.env.DOUBLETICK_WABA_NUMBER
                    );
                }

                let dtResult;

                // Sirf DoubleTick API ka try-catch
                try {
                    dtResult = await axios.post(
                        "https://public.doubletick.io/team-member/assign",
                        payload,
                        {
                            headers: {
                                accept: "application/json",
                                "content-type": "application/json",
                                Authorization: process.env.DOUBLETICK_API_KEY,
                            },
                            timeout: 10000,
                        }
                    );

                } catch (dtError) {
                    const errDetail =
                        dtError.response?.data || dtError.message;

                    setFields.assignmentReason =
                        typeof errDetail === "string"
                            ? errDetail
                            : JSON.stringify(errDetail);

                    console.error(`[RR-Assign][${reqId}] DoubleTick failed`, {
                        status: dtError.response?.status || null,
                        error: errDetail,
                    });

                    assignment = {
                        assigned: false,
                        role: assignmentRole,
                        reason: "DOUBLE_TICK_ASSIGNMENT_FAILED",
                        assignmentReason: setFields.assignmentReason,
                        agentName: nextAgent.name,
                        error: errDetail,
                    };
                }

                // API success hone par hi counter increment
                if (dtResult) {
                    await markRoundRobinSuccess(assignmentRole);

                    setFields.assignedThroughApi = "/assign-lead-agent";
                    setFields.agentName = nextAgent.name;
                    setFields.agent_phone = normalizeAgentPhone(nextAgent.number);
                    setFields.assignedAt = new Date();
                    setFields.assignmentReason = "AGENT_ASSIGNED";

                    assignment = {
                        assigned: true,
                        role: assignmentRole,
                        agentName: nextAgent.name,
                        agent_phone: dtAgentPhone,
                        doubleTickResponse: dtResult.data,
                        assignedAt: setFields.assignedAt,
                        assignmentReason: setFields.assignmentReason,
                    };

                    console.log(`[RR-Assign][${reqId}] DoubleTick success`, {
                        status: dtResult.status,
                        agentName: nextAgent.name,
                        agent_phone: dtAgentPhone,
                    });
                }
            }

            // Lead update bhi queue ke andar hoga
            const lead = await upsertLead(
                { phoneNumber: sanitizedPhone },
                { $set: setFields }
            );

            return { assignment, lead };
        });

        const { assignment, lead } = result;

        console.log(`[RR-Assign][${reqId}] Completed in ${Date.now() - startTime}ms`, {
            leadId: lead?._id,
            leadType: lead?.leadType,
            agentName: lead?.agentName,
            agent_phone: lead?.agent_phone,
            assignmentOk: assignment?.assigned,
        });

        return res.status(200).json({
            success: true,
            message: "Lead agent assignment processed successfully",
            data: lead,
            assignment,
        });

    } catch (error) {
        console.error(`[RR-Assign][${reqId}] Route error`, {
            message: error.message,
            stack: error.stack,
        });

        return res.status(500).json({
            success: false,
            error: error.message,
        });
    }
});

router.post('/upsert-source-date', async (req, res) => {
    try {
        const {
            customerPhone,
            source,
            customerCreatedDate
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({ success: false, message: "customerPhone is required" });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);

        const lead = await upsertLead(
            { phoneNumber: sanitizedPhone },
            {
                $set: {
                    phoneNumber: sanitizedPhone,
                    source: source,
                    date: customerCreatedDate
                }
            }
        );

        res.status(200).json({
            success: true,
            message: "Source and date processed successfully (Updated if existed, Created if new)",
            data: lead
        });

    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});



router.post('/upsert-source-date-funnel', async (req, res) => {
    try {
        const {
            customerPhone,
            source,
            customerCreatedDate,
            funnelStage
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({ success: false, message: "customerPhone is required" });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);

        const user = await User.findOne({
            phone: sanitizedPhone
        }).lean();

        const role =
            user?.fromWonderland ||
                user?.fromCapsule ||
                user?.fromWonderlandInternational
                ? "dtOwner"
                : "eventPlanner";

        const result = await assignLeadWithDoubleTick({
            customerPhone: sanitizedPhone,
            role,
            leadFields: {
                source,
                date: customerCreatedDate,
                funnelStage,
                assignedThroughApi: "/upsert-source-date-funnel",
                leadType: resolveLeadType({
                    isInstaGramLead: false,
                    source
                }),
                isInstaGramLead: false
            }
        });

        return res.status(200).json({
            success: true,
            message: "Lead processed successfully",
            data: result.lead,
            assignment: result.assignment
        });

    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});


router.post('/upsert-callback-requested', async (req, res) => {
    try {
        const { customerNumber, callbackRequestedAt } = req.body;

        if (!customerNumber) {
            return res.status(400).json({
                success: false,
                message: "Customer Phone no. is required",
            });
        }

        const sanitizedPhone = sanitizePhone(customerNumber);

        const lead = await upsertLead(
            { phoneNumber: sanitizedPhone },
            {
                $set: {
                    phoneNumber: sanitizedPhone,
                    callback_requested_at: new Date(),
                },
            }
        );

        return res.status(200).json({
            success: true,
            message: "Callback request timestamp stored successfully",
            data: lead,
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message,
        });
    }
});

router.get("/priority/leads", async (req, res) => {
    try {
        const agentName = String(
            req.query.agent_name || req.query.agentName || ""
        ).trim();

        const search = String(req.query.search || "")
            .trim()
            .slice(0, 50);

        const requestedTag = String(req.query.tag || "")
            .trim()
            .toLowerCase();

        const page = Math.max(
            parseInt(req.query.page, 10) || 1,
            1
        );

        const limit = Math.min(
            Math.max(parseInt(req.query.limit, 10) || 20, 1),
            100
        );

        const skip = (page - 1) * limit;

        // Validate tag filter against senior's original TAGS.
        const validTags = new Set(TAGS.map((tag) => tag.key));

        if (requestedTag && !validTags.has(requestedTag)) {
            return res.status(400).json({
                message: "Invalid priority tag.",
                allowedTags: TAGS.map((tag) => tag.key),
            });
        }

        // Keep existing agent and search filters.
        const and = [
            {
                $or: [
                    { phone: { $nin: [null, ""] } },
                    { phoneNumber: { $nin: [null, ""] } },
                ],
            },
        ];

        if (agentName) {
            and.push({
                agentName: {
                    $regex: `^${escapeRegex(agentName)}$`,
                    $options: "i",
                },
            });
        }

        if (search) {
            const regex = new RegExp(escapeRegex(search), "i");

            const or = [
                { name: regex },
                { agentName: regex },
                { phone: regex },
                { phoneNumber: regex },
            ];

            const digits = search.replace(/\D/g, "");

            if (digits.length >= 3) {
                const digitRegex = new RegExp(
                    digits.split("").join("\\D*")
                );

                or.push(
                    { phone: digitRegex },
                    { phoneNumber: digitRegex }
                );
            }

            and.push({ $or: or });
        }

        const query = { $and: and };

        // Required to support global priority sorting and tag filtering.
        // Fetch only the fields required for priority calculation.
        const leads = await Lead.find(query)
            .select(
                [
                    "name",
                    "agentName",
                    "phone",
                    "phoneNumber",
                    "status",
                    "source",
                    "agent_phone",
                    "date",
                    "eventDate",
                    "event_date_at",
                    "event_details_at",
                    "order_summary_at",
                    "callback_requested_at",
                    "eventDetails",
                    "orderSummary",
                    "funnelStage",
                    "createdAt",
                ].join(" ")
            )
            .sort({ date: -1, _id: -1 })
            .lean();

        const now = Date.now();

        const toMillis = (value) => {
            if (!value) return undefined;

            const result = new Date(value).getTime();

            return Number.isFinite(result) ? result : undefined;
        };

        const normalizePhone = (value) => {
            const digits = String(value || "").replace(/\D/g, "");

            return digits.length > 10
                ? digits.slice(-10)
                : digits;
        };

        const leadPhoneNumbers = [
            ...new Set(
                leads
                    .map((lead) =>
                        normalizePhone(lead.phoneNumber || lead.phone)
                    )
                    .filter((phone) => phone.length === 10)
            ),
        ];

        // Find active orders with status === 1.
        // Support common phone formats, including +91 and 91 prefixes.
        const orderPhoneCandidates = [
            ...new Set(
                leadPhoneNumbers.flatMap((phone) => [
                    phone,
                    `91${phone}`,
                    `+91${phone}`,
                    `0${phone}`,
                ])
            ),
        ];

        const [allLogs, matchingOrders] = await Promise.all([
            leads.length
                ? CallLog.find({
                    lead_id: { $in: leads.map((lead) => lead._id) },
                })
                    .select(
                        "lead_id client_call_id started_at duration_seconds status direction"
                    )
                    .sort({ started_at: 1 })
                    .lean()
                : [],

            orderPhoneCandidates.length
                ? Order.find({
                    status: 1,
                    phone_no: { $in: orderPhoneCandidates },
                })
                    .select("phone_no status")
                    .lean()
                : [],
        ]);

        const logsByLead = new Map();

        for (const log of allLogs) {
            const key = String(log.lead_id);

            if (!logsByLead.has(key)) {
                logsByLead.set(key, []);
            }

            logsByLead.get(key).push(log);
        }

        const convertedPhones = new Set(
            matchingOrders
                .map((order) => normalizePhone(order.phone_no))
                .filter((phone) => phone.length === 10)
        );

        const evaluatedLeads = leads.map((lead) => {
            const id = String(lead._id);

            const phone = lead.phone || lead.phoneNumber || "";
            const normalizedPhone = normalizePhone(
                lead.phoneNumber || lead.phone
            );

            const logs = logsByLead.get(id) || [];

            const isConverted =
                normalizedPhone.length === 10 &&
                convertedPhones.has(normalizedPhone);

            // Converted takes precedence over expired.
            const eventDate = String(lead.eventDate || "");
            const eventDateMatch =
                /^(\d{4})-(\d{2})-(\d{2})$/.exec(eventDate);

            let isExpired = false;

            if (!isConverted && eventDateMatch) {
                const [, year, month, day] = eventDateMatch;

                const eventDay = Math.floor(
                    Date.UTC(
                        Number(year),
                        Number(month) - 1,
                        Number(day)
                    ) / 86400000
                );

                // Match senior's India timezone logic.
                const todayIndia = Math.floor(
                    (now + 330 * 60000) / 86400000
                );

                isExpired = eventDay < todayIndia;
            }

            // Convert call logs to the exact PriorityCall input shape.
            const calls = logs
                .filter((log) => toMillis(log.started_at) !== undefined)
                .map((log) => ({
                    at: toMillis(log.started_at),
                    outgoing: log.direction === "outgoing",
                    connected: log.status === "connected",
                    durationSeconds: Number(log.duration_seconds || 0),
                }));

            // Keep the senior's priority logic.
            // No callbackAt is passed, so no scheduled-callback time is assumed.
            const priority = computePriority(
                {
                    createdAt: toMillis(lead.createdAt),
                    status: isConverted
                        ? "converted"
                        : lead.status || undefined,
                    eventDate: lead.eventDate || undefined,
                    eventDateAt: toMillis(lead.event_date_at),
                    eventDetailsAt: toMillis(lead.event_details_at),
                    orderSummaryAt: toMillis(lead.order_summary_at),
                    callbackRequestedAt: toMillis(
                        lead.callback_requested_at
                    ),
                    calls,
                },
                now
            );

            const status = isConverted
                ? "converted"
                : isExpired
                    ? "expired"
                    : "open";

            // Backend-only override for converted/expired leads.
            const finalPriority = isConverted || isExpired
                ? {
                    ...priority,
                    tag: "closed",
                    label: "Closed",
                    tone: "muted",
                    rank: 12,
                    actionable: false,
                    reason: isConverted
                        ? "Matching converted order found"
                        : "Event date has passed",
                    overdue: false,
                }
                : priority;

            return {
                id,
                name: lead.name || lead.agentName || "",
                phone,
                phoneNumber: lead.phoneNumber || "",
                status,
                source: lead.source || "",
                date: lead.date || "",
                eventDate: lead.eventDate || "",
                agent_phone: lead.agent_phone || "",
                agentName: lead.agentName || "",
                orderSummary: lead.orderSummary || "",
                eventDetails: lead.eventDetails || "",

                // Full priority object from the senior's function.
                priority: finalPriority,
                priorityTag: finalPriority.tag,

                call_logs: logs.map((log) => ({
                    id: String(log._id),
                    client_call_id: log.client_call_id,
                    started_at: log.started_at,
                    duration_seconds: log.duration_seconds,
                    status: log.status,
                    direction: log.direction,
                })),
            };
        });

        // Count all matching leads before applying the tag filter.
        const priorityCounts = Object.fromEntries(
            TAGS.map((tag) => [tag.key, 0])
        );

        const statusCounts = {
            converted: 0,
            expired: 0,
            open: 0,
        };

        for (const lead of evaluatedLeads) {
            priorityCounts[lead.priorityTag] =
                (priorityCounts[lead.priorityTag] || 0) + 1;

            statusCounts[lead.status]++;
        }

        // Converted first, expired second; all other leads use senior's sorter.
        // evaluatedLeads.sort((a, b) => {
        //     const statusRank = {
        //         converted: 0,
        //         expired: 1,
        //         open: 2,
        //     };

        //     const difference =
        //         statusRank[a.status] - statusRank[b.status];

        //     if (difference !== 0) return difference;

        //     return comparePriority(a.priority, b.priority);
        // });

        // evaluatedLeads.sort((a, b) => {
        //     const statusRank = {
        //         converted: 0,
        //         expired: 1,
        //         open: 2,
        //     };

        //     const difference =
        //         statusRank[a.status] - statusRank[b.status];

        //     if (difference !== 0) return difference;

        //     return comparePriority(a.priority, b.priority);
        // });


        evaluatedLeads.sort((a, b) => {
            return comparePriority(a.priority, b.priority);
        });


        // Tag filter works with ?tag=hot, ?tag=callback, etc.
        const filteredLeads = requestedTag
            ? evaluatedLeads.filter(
                (lead) => lead.priorityTag === requestedTag
            )
            : evaluatedLeads;

        const totalItems = filteredLeads.length;
        const totalPages = Math.ceil(totalItems / limit);

        const data = filteredLeads.slice(skip, skip + limit);

        res.set("Cache-Control", "no-store");

        return res.status(200).json({
            data,
            counts: {
                priorities: priorityCounts,
                statuses: statusCounts,
            },
            pagination: {
                currentPage: page,
                perPage: limit,
                totalItems,
                totalPages,
                hasNextPage: page < totalPages,
                hasPrevPage: page > 1,
            },
        });
    } catch (error) {
        console.error("GET /leads error:", error);

        return res.status(500).json({
            message: "Failed to fetch leads.",
            error: error.message,
        });
    }
});



router.post('/assign-dt-leads-website-loggin-users', async (req, res) => {
    try {
        const {
            customerPhone,
            source,
            customerCreatedDate
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({
                success: false,
                message: "customerPhone is required"
            });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);

        // Check customer in User collection
        const user = await User.findOne({
            phone: sanitizedPhone
        }).lean();

        console.log("========== USER ROLE DEBUG ==========");
        console.log("Customer Phone:", sanitizedPhone);
        console.log("User Found:", !!user);
        console.log("User Data:", user);
        console.log("fromWonderland:", user?.fromWonderland);
        console.log("fromCapsule:", user?.fromCapsule);
        console.log(
            "fromWonderlandInternational:",
            user?.fromWonderlandInternational
        );
        console.log("=====================================");

        // Select role based on user flags
        let role = "eventPlanner";

        if (
            user?.fromWonderland ||
            user?.fromCapsule ||
            user?.fromWonderlandInternational
        ) {
            role = "dtOwner";
        }

        const result = await assignLeadWithDoubleTick({
            customerPhone: sanitizedPhone,
            role,
            leadFields: {
                source,
                date: customerCreatedDate,
                assignedThroughApi: "/assign-dt-leads-website-loggin-users",
                leadType:
                    source === "Website login users"
                        ? "websiteLoginUser"
                        : "other",
                isInstaGramLead: false
            }
        });

        return res.status(200).json({
            success: true,
            message: "Website login lead processed successfully",
            role,
            assignment: result.assignment,
            data: result.lead
        });

    } catch (error) {
        console.error("Website login lead assignment error:", error);

        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.post('/assign-dt-leads-loggin-users', async (req, res) => {
    try {
        const {
            customerPhone,
            source,
            customerCreatedDate
        } = req.body;

        if (!customerPhone) {
            return res.status(400).json({
                success: false,
                message: "customerPhone is required"
            });
        }

        const sanitizedPhone = sanitizePhone(customerPhone);

        // Check customer in User collection
        const user = await User.findOne({
            phone: sanitizedPhone
        }).lean();

        // Select role based on user flags
        let role = "eventPlanner";

        if (
            user?.fromWonderland ||
            user?.fromCapsule ||
            user?.fromWonderlandInternational
        ) {
            role = "dtOwner";
        }

        const result = await assignLeadWithDoubleTick({
            customerPhone: sanitizedPhone,
            role,
            leadFields: {
                source,
                date: customerCreatedDate,
                assignedThroughApi: "/assign-dt-leads-loggin-users",
                leadType:
                    source === "Website login users"
                        ? "websiteLoginUser"
                        : "other",
                isInstaGramLead: false
            }
        });

        return res.status(200).json({
            success: true,
            message: "Login lead processed successfully",
            role,
            assignment: result.assignment,
            data: result.lead
        });

    } catch (error) {
        console.error("Login lead assignment error:", error);

        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

module.exports = {
    router,
    syncLeadsFromSheet,
    normalizeAgentPhone,
    toDoubleTickPhone,
    getAvailableAgents,
    pickNextAgentByRoundRobin,
    markRoundRobinSuccess,
    runInRoleQueue,
    createOrAssignLeadOnly,
};