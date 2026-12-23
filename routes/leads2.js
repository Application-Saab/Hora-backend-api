
const mongoose = require("mongoose");
const XLSX = require("xlsx");
const path = require("path");
const readline = require("readline");

require("dotenv").config({
    path: path.resolve(__dirname, "../.env")
});

const Lead = require("../models/leads");

const EXCEL_FILE = path.join(
    __dirname,
    "All-customers-members-179794649023.xlsx"
);

const TARGET_DATE = "22/12/2026";

// Deletion ki explicit permission
const CONFIRM_DELETE = "DELETE_ONLY_22_12_2026_UNMATCHED";

// Comparison ke liye 91 remove hoga.
// Database mein original phone number change nahi hoga.
function normalizePhone(phone) {
    let number = String(phone || "").replace(/\D/g, "");

    if (number.length === 12 && number.startsWith("91")) {
        number = number.substring(2);
    }

    if (number.length === 11 && number.startsWith("0")) {
        number = number.substring(1);
    }

    return number;
}

function normalizeDate(date) {
    if (!date) return "";

    const value = String(date).trim();

    const match = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);

    if (match) {
        return `${match[1].padStart(2, "0")}/${match[2].padStart(2, "0")}/${match[3]}`;
    }

    return value;
}

async function askConfirmation() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    return new Promise(resolve => {
        rl.question(
            "\nType DELETE to permanently delete unmatched records: ",
            answer => {
                rl.close();
                resolve(answer.trim());
            }
        );
    });
}

async function main() {
    try {
        if (!process.env.DATABASE_URL) {
            throw new Error("DATABASE_URL not found in .env");
        }

        await mongoose.connect(process.env.DATABASE_URL);

        console.log("MongoDB connected.");

        // Excel read
        const workbook = XLSX.readFile(EXCEL_FILE);
        const worksheet = workbook.Sheets[workbook.SheetNames[0]];

        const excelRows = XLSX.utils.sheet_to_json(worksheet, {
            defval: ""
        });

        const excelNumbers = new Set();

        for (const row of excelRows) {
            const phone = normalizePhone(row["Phone number"]);

            if (phone) {
                excelNumbers.add(phone);
            }
        }

        console.log("\nExcel rows:", excelRows.length);
        console.log("Unique Excel numbers:", excelNumbers.size);

        if (excelNumbers.size !== 133) {
            throw new Error("Excel unique number count is not 133. Deletion stopped.");
        }

        // Sirf target date ke records
        const allTodayLeads = await Lead.find({
            date: TARGET_DATE
        }).lean();

        // Date normalization fallback for records with alternate date formatting
        const todayLeads = allTodayLeads.length
            ? allTodayLeads
            : (await Lead.find({}).lean()).filter(
                lead => normalizeDate(lead.date) === TARGET_DATE
            );

        console.log("\nTarget date:", TARGET_DATE);
        console.log("Today's DB records:", todayLeads.length);

        if (todayLeads.length === 0) {
            throw new Error("No records found for target date. Deletion stopped.");
        }

        const matchedLeads = [];
        const unmatchedLeads = [];
        const matchedNumbers = new Set();

        for (const lead of todayLeads) {
            const dbPhone = normalizePhone(lead.phoneNumber);

            if (dbPhone && excelNumbers.has(dbPhone)) {
                matchedLeads.push(lead);
                matchedNumbers.add(dbPhone);
            } else {
                unmatchedLeads.push(lead);
            }
        }

        const missingExcelNumbers = [...excelNumbers].filter(
            phone => !matchedNumbers.has(phone)
        );

        console.log("\n========== FINAL SUMMARY ==========");
        console.log("Excel unique numbers:", excelNumbers.size);
        console.log("Today's DB records:", todayLeads.length);
        console.log("Matching records to KEEP:", matchedLeads.length);
        console.log("Unmatched records to DELETE:", unmatchedLeads.length);
        console.log("Excel numbers not found:", missingExcelNumbers.length);
        console.log("===================================");

        console.log("\nMissing Excel numbers:");
        console.table(missingExcelNumbers);

        console.log("\nRecords to KEEP:");
        console.table(
            matchedLeads.map(lead => ({
                id: String(lead._id),
                phoneNumber: lead.phoneNumber,
                date: lead.date
            }))
        );

        // Safety: matched numbers must be unique
        if (matchedNumbers.size !== matchedLeads.length) {
            throw new Error(
                "Duplicate matching phone numbers found in DB. Deletion stopped."
            );
        }

        if (matchedLeads.length === 0) {
            throw new Error("No matching records found. Deletion stopped.");
        }

        if (
            matchedLeads.length + unmatchedLeads.length !== todayLeads.length
        ) {
            throw new Error("Record count mismatch. Deletion stopped.");
        }

        if (CONFIRM_DELETE !== "DELETE_ONLY_22_12_2026_UNMATCHED") {
            throw new Error("Deletion confirmation flag is not set.");
        }

        console.log("\nWARNING: Only unmatched records of", TARGET_DATE, "will be deleted.");

        const answer = await askConfirmation();

        if (answer !== "DELETE") {
            console.log("\nDeletion cancelled. No records deleted.");
            return;
        }

        // Exact IDs from target-date unmatched records only
        const unmatchedIds = unmatchedLeads.map(lead => lead._id);

        if (unmatchedIds.length === 0) {
            console.log("\nNo unmatched records to delete.");
            return;
        }

        const result = await Lead.deleteMany({
            _id: { $in: unmatchedIds },
            date: TARGET_DATE
        });

        console.log("\n========== DELETION RESULT ==========");
        console.log("Records deleted:", result.deletedCount);
        console.log("Records retained:", matchedLeads.length);
        console.log("=====================================");

        if (result.deletedCount !== unmatchedIds.length) {
            console.log(
                "WARNING: Deleted count differs from the planned count. Please verify DB."
            );
        }

        // Verify retained matching IDs still exist
        const keepIds = matchedLeads.map(lead => lead._id);

        const remainingKept = await Lead.countDocuments({
            _id: { $in: keepIds }
        });

        console.log("Matching records still present:", remainingKept);

        console.log("\nProcess completed.");

    } catch (error) {
        console.error("\nERROR:", error.message);
    } finally {
        await mongoose.disconnect();
        console.log("\nMongoDB disconnected.");
    }
}

main();
