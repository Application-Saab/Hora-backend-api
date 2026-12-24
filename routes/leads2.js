
const mongoose = require("mongoose");
const fs = require("fs");
const csv = require("csv-parser");
require("dotenv").config();

const Lead = require("../models/leads2");
const Team = require("../models/team");
const Attendance = require("../models/attendence");
const User = require("../models/user");

const axios = require("axios");

const path = require("path");

const CSV_FILE = path.resolve(
    __dirname,
    "../All-customers-members-1797918920897.csv"
); 
const BATCH_SIZE = 2000;

require("dotenv").config({
    path: path.resolve(__dirname, "../.env")
});

let totalRead = 0;
let totalInserted = 0;
let totalExisting = 0;
let totalInvalid = 0;
let totalAssignedFromCSV = 0;
let totalReassigned = 0;
let totalAssignmentFailed = 0;

const sanitizePhone = (phone) => {
    if (!phone) return "";

    const cleaned = String(phone).replace(/\D/g, "");

    return cleaned.length >= 10
        ? cleaned.slice(-10)
        : cleaned;
};

// =====================================
// DATE HELPERS
// =====================================

function normalizeLeadDate(value) {
    const raw = String(value || "").trim();

    if (!raw) return "";

    const match = raw.match(
        /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s+.*)?$/
    );

    if (!match) return "";

    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);

    const date = new Date(Date.UTC(year, month - 1, day));

    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day
    ) {
        return "";
    }

    return `${String(day).padStart(2, "0")}/${String(month).padStart(2, "0")}/${year}`;
}

function getLeadDateTimestamp(value) {
    const normalized = normalizeLeadDate(value);

    if (!normalized) return Number.MAX_SAFE_INTEGER;

    const [day, month, year] = normalized.split("/").map(Number);

    return Date.UTC(year, month - 1, day);
}

// =====================================
// TODAY / AGENT AVAILABILITY
// =====================================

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
                return currentMinutes < 12 * 60
                    ? { ok: false, reason: "firstHalfLeave" }
                    : { ok: true, reason: "availableAfterFirstHalf" };
            }

            if (/Second Half/i.test(session)) {
                return currentMinutes >= 12 * 60
                    ? { ok: false, reason: "secondHalfLeave" }
                    : { ok: true, reason: "availableBeforeSecondHalf" };
            }

            return { ok: false, reason: "halfDaySessionMissing" };
        }

        return { ok: false, reason: "unknownLeaveType" };
    }

    return { ok: true, reason: "available" };
}

async function getAvailableAgents(role = "eventPlanner") {
    const {
        dateStr,
        dayName,
        currentMinutes
    } = getTodayIST();

    const agents = await Team.find({
        role,
        isActive: true,
        isPause: { $ne: true },
        number: { $gt: 0 }
    })
        .sort({ _id: 1 })
        .lean();

    if (!agents.length) {
        console.log("[CSV Import] No active agents found.");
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

    const available = agents.filter(agent => {
        const attendance = attendanceMap.get(String(agent._id));

        return isAgentAvailableToday(
            agent,
            attendance,
            dateStr,
            dayName,
            currentMinutes
        ).ok;
    });

    console.log(
        "[CSV Import] Available agents:",
        available.map(a => ({
            name: a.name,
            number: sanitizePhone(a.number)
        }))
    );

    return available;
}

// =====================================
// READ EXISTING LEADS ONCE
// =====================================

async function loadExistingLeadData() {
    console.log("[CSV Import] Loading existing leads once...");

    const existingPhoneSet = new Set();
    const countMap = new Map();

    const cursor = Lead.find(
        {},
        {
            phoneNumber: 1,
            agent_phone: 1
        }
    )
        .lean()
        .cursor();

    let scanned = 0;

    for await (const lead of cursor) {
        scanned++;

        const customerPhone = sanitizePhone(lead.phoneNumber);

        if (customerPhone) {
            existingPhoneSet.add(customerPhone);
        }

        const agentPhone = sanitizePhone(lead.agent_phone);

        if (agentPhone) {
            countMap.set(
                agentPhone,
                (countMap.get(agentPhone) || 0) + 1
            );
        }
    }

    console.log("[CSV Import] Existing leads loaded:", scanned);

    return {
        existingPhoneSet,
        countMap
    };
}

// =====================================
// PICK NEXT AGENT
// =====================================

function pickNextAgent(availableAgents, countMap) {
    if (!availableAgents.length) {
        return null;
    }

    let selectedAgent = null;
    let minimumCount = Infinity;

    for (const agent of availableAgents) {
        const phone = sanitizePhone(agent.number);

        if (!phone) continue;

        const count = countMap.get(phone) || 0;

        if (count < minimumCount) {
            minimumCount = count;
            selectedAgent = agent;
        }
    }

    return selectedAgent;
}

function toDoubleTickPhone(phone) {
    const digits = String(phone || "").replace(/\D/g, "");
    if (!digits) return "";
    return digits.length === 10 ? `91${digits}` : digits;
}

// =====================================
// PROCESS ONE LEAD
// =====================================

async function prepareLeadAssignment(
    leadData,
    availableAgents,
    allAgentsMap,
    countMap,
    userMap
) {
    try {
        // 1. Find customer in User model
        const user = userMap.get(leadData.phoneNumber);

        // 2. Decide assignment role
        const isDtOwnerLead = [
            user?.fromWonderland,
            user?.fromWonderlandInternational,
            user?.fromCapsule
        ].some(value => value === true);

        const assignmentRole = isDtOwnerLead
            ? "dtOwner"
            : "eventPlanner";

        const roleAgents = availableAgents[assignmentRole];

        console.log("[CSV Import] Assignment role:", {
            customerPhone: leadData.phoneNumber,
            userFound: !!user,
            assignmentRole
        });

        // 3. Check CSV agent in selected role
        const csvAgentPhone = sanitizePhone(leadData.agent_phone);

        let nextAgent = null;
        let assignedFromCSV = false;

        if (csvAgentPhone) {
            const matchedAgent = allAgentsMap.get(
                `${assignmentRole}:${csvAgentPhone}`
            );

            if (matchedAgent) {
                nextAgent = matchedAgent;
                assignedFromCSV = true;
            }
        }

        // 4. If CSV agent not found, pick least-loaded available agent
        if (!nextAgent) {
            nextAgent = pickNextAgent(roleAgents, countMap);
        }

        if (!nextAgent) {
            totalAssignmentFailed++;

            console.log("[CSV Import] No agent available:", {
                customerPhone: leadData.phoneNumber,
                assignmentRole
            });

            leadData.agentName = "";
            leadData.agent_phone = "";

            return leadData;
        }

        // 5. Prepare DoubleTick payload
        const dtCustomerPhone = toDoubleTickPhone(
            leadData.phoneNumber
        );

        const dtAgentPhone = toDoubleTickPhone(
            nextAgent.number
        );

        const payload = {
            customerPhoneNumber: dtCustomerPhone,
            assignedUserPhoneNumber: dtAgentPhone,
            reassign: false
        };

        // 6. Call DoubleTick API
        const { data, status } = await axios.post(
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

        // 7. Save assignment after successful API call
        leadData.agentName = nextAgent.name;
        leadData.agent_phone = sanitizePhone(nextAgent.number);

        // 8. Update counts
        countMap.set(
            leadData.agent_phone,
            (countMap.get(leadData.agent_phone) || 0) + 1
        );

        if (assignedFromCSV) {
            totalAssignedFromCSV++;
        } else {
            totalReassigned++;
        }

        console.log("[CSV Import] DoubleTick assignment successful:", {
            customerPhone: dtCustomerPhone,
            agentName: nextAgent.name,
            agentPhone: dtAgentPhone,
            assignmentRole,
            status
        });

        return leadData;

    } catch (error) {
        totalAssignmentFailed++;

        console.error("[CSV Import] DoubleTick assignment failed:", {
            customerPhone: leadData.phoneNumber,
            error: error.response?.data || error.message
        });

        leadData.agentName = "";
        leadData.agent_phone = "";

        return leadData;
    }
}

// =====================================
// INSERT BATCH
// =====================================

async function insertBatch(
    batch,
    availableAgents,
    allAgentsMap,
    countMap,
    existingPhoneSet
) {
    if (!batch.length) return;

    // CSV duplicates remove; first (oldest) record preserved
    const uniqueRows = [];
    const batchPhoneSet = new Set();

    for (const row of batch) {
        if (batchPhoneSet.has(row.phoneNumber)) {
            totalExisting++;
            continue;
        }

        batchPhoneSet.add(row.phoneNumber);
        uniqueRows.push(row);
    }

    // Existing database duplicates skip
    const newRows = [];

    for (const row of uniqueRows) {
        if (existingPhoneSet.has(row.phoneNumber)) {
            totalExisting++;
            continue;
        }

        // Add immediately to prevent duplicate across future batches
        existingPhoneSet.add(row.phoneNumber);

        newRows.push(row);
    }

    if (!newRows.length) return;

    // Assignment is synchronous; no unnecessary concurrency workers
    const users = await User.find({
        phone: {
            $in: newRows.map(row => row.phoneNumber)
        }
    })
        .select("phone fromWonderland fromWonderlandInternational fromCapsule")
        .lean();

    const userMap = new Map();

    users.forEach(user => {
        const phone = sanitizePhone(user.phone);

        if (phone) {
            userMap.set(phone, user);
        }
    });

    const preparedRows = await Promise.all(
        newRows.map(row =>
            prepareLeadAssignment(
                row,
                availableAgents,
                allAgentsMap,
                countMap,
                userMap
            )
        )
    );

    const operations = preparedRows.map(row => ({
        updateOne: {
            filter: {
                phoneNumber: row.phoneNumber
            },
            update: {
                $setOnInsert: row
            },
            upsert: true
        }
    }));

    const result = await Lead.bulkWrite(
        operations,
        {
            ordered: false
        }
    );

    totalInserted += result.upsertedCount || 0;

    console.log("[CSV Import] Progress:", {
        inserted: totalInserted,
        existing: totalExisting,
        reassigned: totalReassigned,
        assignmentFailed: totalAssignmentFailed
    });
}

// =====================================
// MAIN CSV IMPORT
// =====================================

async function importCSV() {
    try {
        await mongoose.connect(process.env.DATABASE_URL);

        console.log("Local DB connected");

        console.log(
            "Target collection:",
            Lead.collection.name
        );

        const availableAgents = {
            eventPlanner: await getAvailableAgents("eventPlanner"),
            dtOwner: await getAvailableAgents("dtOwner")
        };

        const allAgents = await Team.find({
            role: { $in: ["eventPlanner", "dtOwner"] },
            number: { $gt: 0 }
        }).lean();

        const allAgentsMap = new Map();

        allAgents.forEach(agent => {
            const phone = sanitizePhone(agent.number);

            if (phone) {
                allAgentsMap.set(`${agent.role}:${phone}`, agent);
            }
        });

        // 3. Read existing leads only ONCE
        const {
            existingPhoneSet,
            countMap
        } = await loadExistingLeadData();

        console.log(
            "[CSV Import] Initial agent lead counts:",
            {
                eventPlanner: availableAgents.eventPlanner.map(agent => ({
                    name: agent.name,
                    number: sanitizePhone(agent.number),
                    total: countMap.get(sanitizePhone(agent.number)) || 0
                })),
                dtOwner: availableAgents.dtOwner.map(agent => ({
                    name: agent.name,
                    number: sanitizePhone(agent.number),
                    total: countMap.get(sanitizePhone(agent.number)) || 0
                }))
            }
        );

        // 4. Read CSV
        const allRows = [];

        const stream = fs.createReadStream(CSV_FILE).pipe(
            csv({
                mapHeaders: ({ header, index }) => {
                    if (index === 36) {
                        return "Source_duplicate";
                    }

                    return header.trim();
                }
            })
        );

        for await (const row of stream) {
            totalRead++;

            const phoneNumber = sanitizePhone(row["Phone number"]);

            if (!phoneNumber) {
                totalInvalid++;
                continue;
            }

            const agentPhone = sanitizePhone(
                row["Agent Phone Number"]
            );

            const leadData = {
                phoneNumber,

                source: String(row["Source"] || "").trim(),

                date: normalizeLeadDate(
                    row["Customer Date Created"]
                ),

                eventDate: String(
                    row["Event dates"] || ""
                ).trim(),

                orderSummary: String(
                    row["Order summary"] || ""
                ).trim(),

                eventDetails: String(
                    row["Event Details"] || ""
                ).trim(),

                agent_phone: agentPhone,

                funnelStage: String(
                    row["Funnel stage"] || ""
                ).trim()
            };

            allRows.push({
                leadData,
                originalIndex: allRows.length,
                sortDate: getLeadDateTimestamp(
                    row["Customer Date Created"]
                )
            });
        }

        // 5. Oldest first
        allRows.sort((a, b) =>
            (a.sortDate - b.sortDate) ||
            (a.originalIndex - b.originalIndex)
        );

        console.log("[CSV Import] CSV rows loaded:", allRows.length);

        // 6. Process batches
        for (let i = 0; i < allRows.length; i += BATCH_SIZE) {
            const batch = allRows
                .slice(i, i + BATCH_SIZE)
                .map(item => item.leadData);

            await insertBatch(
                batch,
                availableAgents,
                allAgentsMap,
                countMap,
                existingPhoneSet
            );
        }

        console.log("\n========== IMPORT COMPLETE ==========");

        console.log({
            totalRead,
            totalInserted,
            totalExisting,
            totalInvalid,
            totalAssignedFromCSV,
            totalReassigned,
            totalAssignmentFailed
        });

    } catch (error) {
        console.error("CSV Import Error:", error);

    } finally {
        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
        }

        console.log("Database disconnected");
    }
}

importCSV();
