const express = require('express');
const router = express.Router();
const team = require('../models/team');
const Attendance = require("../models/attendence.js")
const Lead = require("../models/leads")
const axios = require("axios");
const {
    normalizeAgentPhone,
    toDoubleTickPhone,
    getAvailableAgents,
    pickNextAgentByBucket
} = require("./leads");

router.get('/getAll', async (req, res, next) => {
    try {
        const { number } = req.query;

        const filter = {};

        if (number) {
            filter.number = Number(number);
        }

        const teams = await team.find(filter).sort({ createdAt: -1 });

        return res.status(200).json({
            error: false,
            message: "All team fetched successfully",
            data: teams,
        });
    } catch (error) {
        next(error);
    }
});

router.post("/add", async (req, res, next) => {
    try {
        const {
            name,
            number,
            alternativeNumber,
            dob,
            address,
            weekOff,
            role,
        } = req.body;

        const newTeam = new team({
            name: name || "",
            number: number ? Number(number) : 0,
            alternativeNumber: alternativeNumber
                ? Number(alternativeNumber)
                : 0,
            dob: dob || "",
            address: address || "",
            weekOff: weekOff || "",
            role: role || "",
        });

        const savedTeam = await newTeam.save();

        return res.status(201).json({
            error: false,
            message: "Team added successfully",
            data: savedTeam,
        });
    } catch (error) {
        next(error);
    }
});

router.get('/get-monthly', async (req, res, next) => {
    try {
        const { month, year } = req.query;
        const startDate = `${year}-${String(Number(month) + 1).padStart(2, '0')}-01`;
        const endDate = `${year}-${String(Number(month) + 1).padStart(2, '0')}-31`;

        const records = await Attendance.find({
            date: { $gte: startDate, $lte: endDate }
        });

        return res.status(200).json({ error: false, data: records });
    } catch (error) {
        next(error);
    }
});
        
router.put('/edit/:id', async (req, res, next) => {
    try {
        const { id } = req.params;

        const {
            name,
            number,
            alternativeNumber,
            dob,
            address,
            weekOff
        } = req.body;

        const updatedTeam = await team.findByIdAndUpdate(
            id,
            {
                name,
                number,
                alternativeNumber,
                dob,
                address,
                weekOff
            },
            {
                new: true,
                runValidators: true,
            }
        );

        if (!updatedTeam) {
            return res.status(404).json({
                error: true,
                message: "Team not found",
            });
        }

        return res.status(200).json({
            error: false,
            message: "Team updated successfully",
            data: updatedTeam,
        });

    } catch (error) {
        next(error);
    }
});

router.post('/mark', async (req, res, next) => {
    try {
        const { memberId, date, status } = req.body;

        const updated = await Attendance.findOneAndUpdate(
            { memberId, date },
            { status },
            { upsert: true, new: true }
        );

        return res.status(200).json({ error: false, message: "Attendance updated", data: updated });
    } catch (error) {
        next(error);
    }
});

router.post('/apply-leave', async (req, res, next) => {
    try {
        const { memberId, date, leaveType, status, reason } = req.body;

        const updated = await Attendance.findOneAndUpdate(
            { memberId, date },
            { status, leaveType, reason },
            { upsert: true, new: true }
        );

        return res.status(200).json({ error: false, message: "Leave applied successfully", data: updated });
    } catch (error) {
        next(error);
    }
});

router.post('/declare-holiday', async (req, res, next) => {
    try {
        const { date, title, memberId } = req.body;

        if (!date) {
            return res.status(400).json({ success: false, message: 'Date is required' });
        }

        if (memberId && memberId !== 'all') {
            await Attendance.findOneAndUpdate(
                { memberId, date },
                { status: "Holiday", reason: title || "Official Holiday" },
                { upsert: true, new: true }
            );
        } else {
            const allMembers = await team.find({}, '_id');
            if (allMembers.length > 0) {
                const operations = allMembers.map(m => ({
                    updateOne: {
                        filter: { memberId: m._id, date },
                        update: { status: "Holiday", reason: title || "Official Holiday" },
                        upsert: true
                    }
                }));
                await Attendance.bulkWrite(operations);
            }
        }

        return res.status(200).json({ success: true, message: 'Holiday updated successfully' });
    } catch (err) {
        next(err);
    }
});

router.post('/delete/:id', async (req, res, next) => {
    try {
        const { id } = req.params;

        const deletedTeam = await team.findByIdAndDelete(id);

        if (!deletedTeam) {
            return res.status(404).json({
                error: true,
                message: "Team not found",
            });
        }

        return res.status(200).json({
            error: false,
            message: "Team deleted successfully",
            data: deletedTeam,
        });
    } catch (error) {
        next(error);
    }
});


router.post('/toggle-status/:id', async (req, res, next) => {
    try {
        const { id } = req.params;
        const { date, reason } = req.body; // date = inactive date ya active date (YYYY-MM-DD)

        if (!date) {
            return res.status(400).json({ error: true, message: "Date is required" });
        }

        const member = await team.findById(id);
        if (!member) {
            return res.status(404).json({ error: true, message: "Team not found" });
        }

        const wasActive = member.isActive;
        const oldAgentPhone = member.number;

        const openPeriod = member.inactivePeriods.find(p => !p.to);

        if (!openPeriod) {
            member.inactivePeriods.push({ from: date, to: "", reason: reason || "" });
            member.isActive = false;
        } else {
            const d = new Date(date);
            d.setDate(d.getDate() - 1);
            const lastInactiveDay = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

            if (lastInactiveDay < openPeriod.from) {
                member.inactivePeriods.pull(openPeriod._id);
            } else {
                openPeriod.to = lastInactiveDay;
            }
            member.isActive = true;
        }

        await member.save();

        let redistribution = null;

        if (
            wasActive &&
            !member.isActive &&
            member.role === "agent"
        ) {
            console.log("[Agent Redistribution] Starting...", {
                agentName: member.name,
                agentPhone: oldAgentPhone
            });

            const oldAgentPhones = [
                String(oldAgentPhone || ""),
                normalizeAgentPhone(oldAgentPhone),
                toDoubleTickPhone(oldAgentPhone)
            ].filter(Boolean);

            const oldLeads = await Lead.find({
                agent_phone: { $in: oldAgentPhones }
            });

            console.log("[Agent Redistribution] Leads found:", oldLeads.length);

            const availableAgents = await getAvailableAgents();

            console.log(
                "[Agent Redistribution] Available agents:",
                availableAgents.map(agent => ({
                    name: agent.name,
                    number: agent.number
                }))
            );
            let reassigned = 0;
            let failed = 0;

            for (const lead of oldLeads) {

                const nextAgent = await pickNextAgentByBucket(
                    lead.leadType,
                    availableAgents,
                    oldAgentPhone
                );

                if (!nextAgent) {
                    failed++;
                    console.log("[Agent Redistribution] No available agent for lead:", lead._id);
                    continue;
                }

                console.log("[Agent Redistribution] Selected agent:", {
                    leadId: lead._id,
                    leadType: lead.leadType,
                    agentName: nextAgent.name,
                    agentPhone: nextAgent.number
                });

                try {
                    const payload = {
                        customerPhoneNumber: toDoubleTickPhone(lead.phoneNumber),
                        assignedUserPhoneNumber: toDoubleTickPhone(nextAgent.number),
                        reassign: true
                    };

                    await axios.post(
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

                    console.log("[Agent Redistribution] DoubleTick assignment successful:", lead._id);

                    lead.agentName = nextAgent.name;
                    lead.agent_phone = toDoubleTickPhone(nextAgent.number);

                    await lead.save();

                    reassigned++;

                    console.log("[Agent Redistribution] MongoDB updated:", {
                        leadId: lead._id,
                        agentName: lead.agentName,
                        agentPhone: lead.agent_phone
                    });

                } catch (error) {
                    failed++;

                    console.error("[Agent Redistribution] DoubleTick assignment failed:", {
                        leadId: lead._id,
                        error: error.response?.data || error.message
                    });

                    continue;
                }

            }

            redistribution = {
                totalLeads: oldLeads.length,
                reassigned,
                failed
            };

            console.log("[Agent Redistribution] Completed:", redistribution);
        }

        return res.status(200).json({
            error: false,
            message: member.isActive ? "Member activated" : "Member marked inactive",
            data: member,
            redistribution,
        });
    } catch (error) {
        next(error);
    }
});

router.post('/toggle-pause/:id', async (req, res, next) => {
    try {
        const { id } = req.params;

        const member = await team.findById(id);

        if (!member) {
            return res.status(404).json({
                error: true,
                message: "Team not found"
            });
        }

        if (member.role !== "agent") {
            return res.status(400).json({
                error: true,
                message: "Only agents can be paused or resumed"
            });
        }

        member.isPause = !member.isPause;

        await member.save();

        return res.status(200).json({
            error: false,
            message: member.isPause
                ? "Member paused successfully"
                : "Member resumed successfully",
            data: member
        });

    } catch (error) {
        next(error);
    }
});



module.exports = router;
