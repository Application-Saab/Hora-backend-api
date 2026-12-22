const mongoose = require("mongoose");
const fs = require("fs");
const csv = require("csv-parser");
require("dotenv").config();

const Lead = require("../models/leads2");
const Team = require("../models/team");
const Attendance = require("../models/attendence");

const CSV_FILE = "./All-customers-members-1797918920897.csv";
const BATCH_SIZE = 1000;
const ASSIGNMENT_CONCURRENCY = 5;

let totalRead = 0;
let totalInserted = 0;
let totalExisting = 0;
let totalInvalid = 0;
let totalAssignedFromCSV = 0;
let totalReassigned = 0;
let totalAssignmentFailed = 0;

// =====================================
// COMMON HELPERS
// =====================================

function normalizeAgentPhone(phone) {
    return String(phone || "")
        .replace(/\D/g, "")
        .slice(-10);
}

function toDoubleTickPhone(phone) {
    const digits = String(phone || "").replace(/\D/g, "");

    if (!digits) return "";

    return digits.length === 10 ? `91${digits}` : digits;
}

function resolveLeadType({ isInstaGramLead, source }) {
    if (Boolean(isInstaGramLead)) {
        return "instagram";
    }

    if (source == "Website login users") {
        return "websiteLoginUser";
    }

    return "other";
}

function parseBoolean(value) {
    return ["true", "yes", "1"].includes(
        String(value || "").trim().toLowerCase()
    );
}

// =====================================
// DATE HELPERS
// =====================================

function normalizeLeadDate(value) {
    const raw = String(value || "").trim();

    if (!raw) return "";

    // Example: 27-09-2025 20:23
    // Output:   27/09/2025

    const match = raw.match(
        /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s+.*)?$/
    );

    if (!match) return "";

    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);

    const date = new Date(
        Date.UTC(year, month - 1, day)
    );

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

    if (!normalized) {
        return Number.MAX_SAFE_INTEGER;
    }

    const [day, month, year] = normalized
        .split("/")
        .map(Number);

    return Date.UTC(year, month - 1, day);
}

// =====================================
// PARALLEL PROCESSING HELPER
// =====================================

async function runWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);

    let nextIndex = 0;

    async function runWorker() {
        while (true) {
            const currentIndex = nextIndex++;

            if (currentIndex >= items.length) {
                return;
            }

            results[currentIndex] = await worker(
                items[currentIndex],
                currentIndex
            );
        }
    }

    const workerCount = Math.min(limit, items.length);

    await Promise.all(
        Array.from(
            { length: workerCount },
            () => runWorker()
        )
    );

    return results;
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
        return {
            ok: false,
            reason: "inactiveOrPaused"
        };
    }

    if (
        agent.weekOff &&
        agent.weekOff.trim().toLowerCase() === dayName
    ) {
        return {
            ok: false,
            reason: "weekOff"
        };
    }

    const matchedPeriod = (agent.inactivePeriods || []).find(period => {
        return period?.from &&
            period.from <= dateStr &&
            (!period.to || period.to >= dateStr);
    });

    if (matchedPeriod) {
        return {
            ok: false,
            reason: "inactivePeriod"
        };
    }

    if (!attendance) {
        return {
            ok: true,
            reason: "available"
        };
    }

    if (["Absent", "Holiday"].includes(attendance.status)) {
        return {
            ok: false,
            reason: `attendance:${attendance.status}`
        };
    }

    if (attendance.status === "Leave") {
        if (attendance.leaveType === "Full Day") {
            return {
                ok: false,
                reason: "fullDayLeave"
            };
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

                return {
                    ok: true,
                    reason: "availableAfterFirstHalf"
                };
            }

            if (/Second Half/i.test(session)) {
                if (currentMinutes >= 12 * 60) {
                    return {
                        ok: false,
                        reason: "secondHalfLeave"
                    };
                }

                return {
                    ok: true,
                    reason: "availableBeforeSecondHalf"
                };
            }

            return {
                ok: false,
                reason: "halfDaySessionMissing"
            };
        }

        return {
            ok: false,
            reason: "unknownLeaveType"
        };
    }

    return {
        ok: true,
        reason: "available"
    };
}

async function getAvailableAgents() {
    const {
        dateStr,
        dayName,
        currentMinutes
    } = getTodayIST();

    const agents = await Team.find({
        role: "agent",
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
        memberId: {
            $in: agents.map(a => a._id)
        },
        date: dateStr,
        status: {
            $in: ["Absent", "Leave", "Holiday"]
        }
    })
        .select(
            "memberId status leaveType halfDaySession reason updatedAt"
        )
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
        const attendance = attendanceMap.get(
            String(agent._id)
        );

        const check = isAgentAvailableToday(
            agent,
            attendance,
            dateStr,
            dayName,
            currentMinutes
        );

        return check.ok;
    });

    console.log(
        "[CSV Import] Available agents:",
        available.map(a => ({
            name: a.name,
            number: a.number
        }))
    );

    return available;
}

// =====================================
// TOTAL LEADS COUNT
// =====================================

async function getTotalAgentLeadCounts() {
    const counts = await Lead.aggregate([
        {
            $match: {
                agent_phone: {
                    $exists: true,
                    $nin: ["", null]
                }
            }
        },
        {
            $group: {
                _id: {
                    agentPhone: "$agent_phone",
                    bucket: {
                        $cond: [
                            {
                                $eq: [
                                    "$leadType",
                                    "instagram"
                                ]
                            },
                            "instagram",
                            "other"
                        ]
                    }
                },
                total: {
                    $sum: 1
                }
            }
        }
    ]);

    const countMap = new Map();

    counts.forEach(item => {
        const phone = normalizeAgentPhone(
            item._id.agentPhone
        );

        const key = `${item._id.bucket}_${phone}`;

        countMap.set(
            key,
            (countMap.get(key) || 0) + item.total
        );
    });

    return countMap;
}

// =====================================
// CSV ROUND ROBIN FUNCTION
// =====================================

async function pickNextAgentForCSV(
    leadType,
    availableAgents,
    countMap
) {
    const bucket =
        leadType === "instagram"
            ? "instagram"
            : "other";

    if (!availableAgents.length) {
        console.log(
            `[CSV Import] No available agent in ${bucket} bucket.`
        );

        return null;
    }

    const sortedAgents = availableAgents.map(agent => {
        const phone = normalizeAgentPhone(agent.number);

        return {
            ...agent,
            leadCount:
                countMap.get(`${bucket}_${phone}`) || 0
        };
    });

    sortedAgents.sort(
        (a, b) => a.leadCount - b.leadCount
    );

    const nextAgent = sortedAgents[0];

    console.log("[CSV Import] Selected agent:", {
        bucket,
        name: nextAgent.name,
        number: nextAgent.number,
        totalLeads: nextAgent.leadCount
    });

    return nextAgent;
}

// =====================================
// PROCESS ONE LEAD
// =====================================

async function prepareLeadAssignment(
    leadData,
    availableAgents,
    countMap
) {
    const csvAgentPhone = normalizeAgentPhone(
        leadData.agent_phone
    );

    // CSV agent number Team mein mil gaya
    if (csvAgentPhone) {
        const matchedAgent = availableAgents.allAgentsMap.get(
            csvAgentPhone
        );

        if (matchedAgent) {
            leadData.agentName = matchedAgent.name;

            leadData.agent_phone = toDoubleTickPhone(
                matchedAgent.number
            );

            totalAssignedFromCSV++;

            const bucket =
                leadData.leadType === "instagram"
                    ? "instagram"
                    : "other";

            const key = `${bucket}_${csvAgentPhone}`;

            countMap.set(
                key,
                (countMap.get(key) || 0) + 1
            );

            return leadData;
        }

        console.log(
            `[CSV Import] CSV agent not found in Team. Reassigning: ${csvAgentPhone}`
        );
    }

    // CSV agent blank ya invalid hai toh local DB se assign karo
    const nextAgent = await pickNextAgentForCSV(
        leadData.leadType,
        availableAgents.list,
        countMap
    );

    if (!nextAgent) {
        totalAssignmentFailed++;

        leadData.agentName = "";
        leadData.agent_phone = "";

        return leadData;
    }

    const bucket =
        leadData.leadType === "instagram"
            ? "instagram"
            : "other";

    const key = `${bucket}_${normalizeAgentPhone(
        nextAgent.number
    )}`;

    // Local count update
    countMap.set(
        key,
        (countMap.get(key) || 0) + 1
    );

    // Directly local DB ke liye assignment data
    leadData.agentName = nextAgent.name;

    leadData.agent_phone = toDoubleTickPhone(
        nextAgent.number
    );

    totalReassigned++;

    console.log("[CSV Import] Locally assigned:", {
        customer: leadData.phoneNumber,
        agent: nextAgent.name
    });

    return leadData;
}

// =====================================
// INSERT BATCH
// =====================================

async function insertBatch(
    batch,
    availableAgents,
    countMap
) {
    if (!batch.length) return;

    // CSV batch duplicate numbers remove.
    const uniqueRows = [
        ...new Map(
            batch.map(row => [
                row.phoneNumber,
                row
            ])
        ).values()
    ];

    const phoneNumbers = uniqueRows.map(
        row => row.phoneNumber
    );

    // Existing leads check.
    const existingNumbers = await Lead.distinct(
        "phoneNumber",
        {
            phoneNumber: {
                $in: phoneNumbers
            }
        }
    );

    const existingSet = new Set(existingNumbers);

    const newRows = uniqueRows.filter(
        row => !existingSet.has(row.phoneNumber)
    );

    totalExisting += uniqueRows.length - newRows.length;

    if (!newRows.length) return;

    // Agent assignment parallel chalegi.
    const preparedRows = await runWithConcurrency(
        newRows,
        ASSIGNMENT_CONCURRENCY,
        row => prepareLeadAssignment(
            row,
            availableAgents,
            countMap
        )
    );

    // Insert new records.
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
            ordered: true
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
        await mongoose.connect(
            process.env.DATABASE_URL
        );

        console.log("Local DB connected");

        console.log(
            "Target collection:",
            Lead.collection.name
        );


        // All agents and attendance loaded once.
        const availableAgentList = await getAvailableAgents();

        // Team mein existing number wale agents ka map.
        const allAgents = await Team.find({
            role: "agent",
            number: { $gt: 0 }
        }).lean();

        const allAgentsMap = new Map();

        allAgents.forEach(agent => {
            const phone = normalizeAgentPhone(
                agent.number
            );

            if (phone) {
                allAgentsMap.set(phone, agent);
            }
        });

        const availableAgents = {
            list: availableAgentList,
            allAgentsMap
        };

        // Historical total lead counts.
        const countMap = await getTotalAgentLeadCounts();

        console.log(
            "[CSV Import] Initial total lead counts:",
            {
                instagram: availableAgentList.map(agent => ({
                    name: agent.name,
                    total: countMap.get(
                        `instagram_${normalizeAgentPhone(agent.number)}`
                    ) || 0
                })),

                other: availableAgentList.map(agent => ({
                    name: agent.name,
                    total: countMap.get(
                        `other_${normalizeAgentPhone(agent.number)}`
                    ) || 0
                }))
            }
        );

        // CSV ko pehle memory mein read karke oldest-first sort karo.
        // Newest records last insert honge.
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

            const phoneNumber = String(
                row["Phone number"] || ""
            ).trim();

            if (!phoneNumber) {
                totalInvalid++;
                continue;
            }

            const source = String(
                row["Source"] || ""
            ).trim();

            // Instagram AD Source ko Instagram lead indicator maana hai.
            const isInstaGramLead = Boolean(
                String(
                    row["Instagram AD Source"] || ""
                ).trim()
            );

            const leadType = resolveLeadType({
                isInstaGramLead,
                source
            });

            const leadData = {
                phoneNumber,

                source,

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

                agent_phone: String(
                    row["Agent Phone Number"] || ""
                ).trim(),

                funnelStage: String(
                    row["Funnel stage"] || ""
                ).trim(),

                leadType
            };

            allRows.push({
                leadData,

                originalIndex: allRows.length,

                sortDate: getLeadDateTimestamp(
                    row["Customer Date Created"]
                )
            });
        }

        // Oldest date first.
        // Same date wale records CSV ke original order mein rahenge.
        allRows.sort((a, b) => {
            return (a.sortDate - b.sortDate) ||
                (a.originalIndex - b.originalIndex);
        });

        console.log(
            "[CSV Import] CSV rows loaded and sorted:",
            allRows.length
        );

        // Sequential batches: next batch tabhi chalega
        // jab current batch complete ho jayega.
        for (
            let i = 0;
            i < allRows.length;
            i += BATCH_SIZE
        ) {
            const batch = allRows
                .slice(i, i + BATCH_SIZE)
                .map(item => item.leadData);

            await insertBatch(
                batch,
                availableAgents,
                countMap
            );
        }

        console.log(
            "\n========== IMPORT COMPLETE =========="
        );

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
        console.error(
            "CSV Import Error:",
            error
        );

    } finally {
        await mongoose.disconnect();

        console.log("Database disconnected");
    }
}

importCSV();