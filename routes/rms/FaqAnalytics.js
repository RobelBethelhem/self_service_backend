import { Router } from "express";
import mongoose from "mongoose";
import auth from "../../middleware/rms/auth.js";
import roleCheck from "../../middleware/rms/roleCheck.js";
import User from "../../models/rms/User.js";
import Faq from "../../models/rms/Faq.js";
import FaqEvent, { FAQ_EVENTS } from "../../models/rms/FaqEvent.js";
import AiConversation from "../../models/rms/AiConversation.js";
import { snapshotFields, viewerFor } from "../../utils/rms/viewerSnapshot.js";

// FAQ Analytics — how employees use the help button (FAQ list + Ask AI):
//   POST /track                 the help button reports open / search / item / ai_mode
//   GET  /admin/summary         totals, daily use, breakdowns by department,
//                               position and years of service, top searches,
//                               searches with no FAQ match, most-read questions
//   GET  /admin/conversations   Ask AI conversations, newest first, 5 at a time
// Ask AI questions and answers are written by the relay (routes/rms/ZemenAi.js).

const router = Router();

const str = (v, max) =>
    String(v == null ? "" : v)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const fail = (res, where, error) => {
    console.error(`[faq-analytics] ${where} error:`, error);
    return res.status(500).json({ error: true, message: "Internal Server Error" });
};

// ---------------------------------------------------------------------------
// Tracking
// ---------------------------------------------------------------------------

// A reload, a double click or reopening the panel should not count twice.
const DEDUPE_MS = { open: 60000, ai_mode: 60000, item: 60000, search: 5 * 60000 };
// Searches typed in one go ("lea", "leave", "leave days") become one search.
const SEARCH_MERGE_MS = 90000;

router.post("/track", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const body = req.body || {};
        const event = String(body.event || "");
        if (!FAQ_EVENTS.includes(event)) return res.status(400).json({ error: true, message: "Unknown event" });

        const viewer = await viewerFor(req.user._id);
        if (!viewer || !viewer.domain_user) return res.json({ error: false, recorded: false });

        const now = new Date();
        const base = {
            domain_user: viewer.domain_user,
            user_id: viewer.user_id,
            event,
            topic: str(body.topic, 40) || undefined,
            page: str(body.page, 120) || undefined,
            ...snapshotFields(viewer),
            at: now,
        };
        const recent = (extra, ms) =>
            FaqEvent.findOne({ domain_user: viewer.domain_user, event, at: { $gte: new Date(now - ms) }, ...extra })
                .sort({ at: -1 })
                .lean();

        if (event === "search") {
            const query = str(body.query, 200);
            if (query.length < 2) return res.json({ error: false, recorded: false });
            const results = Number.isFinite(Number(body.results)) ? Math.max(0, Math.round(Number(body.results))) : null;
            const lower = query.toLowerCase();

            const last = await recent({}, SEARCH_MERGE_MS);
            const lastQuery = last ? String(last.query || "").toLowerCase() : "";
            if (last && (lower.startsWith(lastQuery) || lastQuery.startsWith(lower))) {
                await FaqEvent.updateOne({ _id: last._id }, { $set: { query, results, at: now } });
                return res.json({ error: false, recorded: "merged" });
            }
            const same = await FaqEvent.exists({
                domain_user: viewer.domain_user,
                event,
                query: new RegExp(`^${escapeRx(query)}$`, "i"),
                at: { $gte: new Date(now - DEDUPE_MS.search) },
            });
            if (same) return res.json({ error: false, recorded: false });
            await FaqEvent.create({ ...base, query, results });
            return res.json({ error: false, recorded: true });
        }

        if (event === "item") {
            const id = String(body.faq_id || "");
            if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: true, message: "Unknown question" });
            if (await recent({ faq_id: id }, DEDUPE_MS.item)) return res.json({ error: false, recorded: false });
            const faq = await Faq.findById(id).select("question topic").lean();
            if (!faq) return res.json({ error: false, recorded: false });
            await FaqEvent.create({ ...base, faq_id: faq._id, question: str(faq.question, 300), topic: faq.topic || base.topic });
            return res.json({ error: false, recorded: true });
        }

        if (await recent({}, DEDUPE_MS[event])) return res.json({ error: false, recorded: false });
        await FaqEvent.create(base);
        return res.json({ error: false, recorded: true });
    } catch (error) {
        return fail(res, "POST /track", error);
    }
});

// ---------------------------------------------------------------------------
// Admin: summary
// ---------------------------------------------------------------------------

// Days are Addis Ababa calendar days (UTC+3 all year).
const EAT_OFFSET_MS = 3 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const RANGES = { 7: 7, 30: 30, 90: 90, all: null };
const MAX_DAILY_DAYS = 180;

const eatMidnight = (date) => {
    const eat = new Date(date.getTime() + EAT_OFFSET_MS);
    return new Date(Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate()) - EAT_OFFSET_MS);
};
const eatDay = (date) => new Date(date.getTime() + EAT_OFFSET_MS).toISOString().slice(0, 10);

const rangeOf = (value) => {
    const key = Object.prototype.hasOwnProperty.call(RANGES, String(value)) ? String(value) : "30";
    const days = RANGES[key];
    const today = eatMidnight(new Date());
    return { key, today, since: days ? new Date(today.getTime() - (days - 1) * DAY_MS) : null };
};

export const EXPERIENCE_BUCKETS = [
    { key: "lt1", label: "Under 1 year", below: 1 },
    { key: "1to3", label: "1 to 3 years", below: 3 },
    { key: "3to5", label: "3 to 5 years", below: 5 },
    { key: "5to10", label: "5 to 10 years", below: 10 },
    { key: "10plus", label: "10 years or more", below: Infinity },
];
const UNKNOWN = "Not in HRIS";

const serviceYears = (employmentDate, now) => {
    const t = Date.parse(`${employmentDate}T00:00:00Z`);
    return Number.isNaN(t) ? null : Math.max(0, (now - t) / (365.25 * DAY_MS));
};

const experienceOf = (employmentDate, now) => {
    const years = serviceYears(employmentDate, now);
    if (years == null) return { key: "unknown", label: UNKNOWN };
    return EXPERIENCE_BUCKETS.find((b) => years < b.below);
};

const sumOf = (name) => ({ $sum: { $cond: [{ $eq: ["$event", name] }, 1, 0] } });
const turnIs = (status) => ({ $sum: { $cond: [{ $eq: ["$turns.status", status] }, 1, 0] } });

// Usage rows for one breakdown, busiest first.
const groupUsers = (people, keyOf, labelOf = keyOf) => {
    const groups = new Map();
    people.forEach((p) => {
        const key = keyOf(p);
        const g = groups.get(key) || {
            key,
            label: labelOf(p),
            users: 0,
            help_users: 0,
            opens: 0,
            searches: 0,
            items: 0,
            ai_users: 0,
            ai_questions: 0,
        };
        g.users += 1;
        if (p.opens) g.help_users += 1;
        g.opens += p.opens;
        g.searches += p.searches;
        g.items += p.items;
        if (p.ai_questions) g.ai_users += 1;
        g.ai_questions += p.ai_questions;
        groups.set(key, g);
    });
    return [...groups.values()].sort((a, b) => b.users - a.users || b.opens + b.ai_questions - (a.opens + a.ai_questions));
};

router.get("/admin/summary", auth, roleCheck(["admin"]), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
        const { key: rangeKey, today, since } = rangeOf(req.query.range);
        const match = since ? { at: { $gte: since } } : {};
        const turnMatch = since ? { "turns.at": { $gte: since } } : {};

        let dailySince = since;
        if (!dailySince) {
            const first = await FaqEvent.findOne({}, { at: 1 }).sort({ at: 1 }).lean();
            dailySince = first ? eatMidnight(first.at) : today;
        }
        const earliest = new Date(today.getTime() - (MAX_DAILY_DAYS - 1) * DAY_MS);
        if (dailySince < earliest) dailySince = earliest;

        const snapshot = {
            user_id: { $last: "$user_id" },
            name: { $last: "$name" },
            department: { $max: "$department" },
            position: { $max: "$position" },
            job_grade: { $max: "$job_grade" },
            employment_date: { $max: "$employment_date" },
        };

        const [helpRows, searchRows, itemRows, dailyHelp, aiRows, dailyAi, portalUsers] = await Promise.all([
            FaqEvent.aggregate([
                { $match: match },
                { $sort: { at: 1 } },
                {
                    $group: {
                        _id: "$domain_user",
                        ...snapshot,
                        opens: sumOf("open"),
                        searches: sumOf("search"),
                        items: sumOf("item"),
                        ai_opens: sumOf("ai_mode"),
                        last_at: { $max: "$at" },
                    },
                },
            ]),
            FaqEvent.aggregate([
                { $match: { ...match, event: "search" } },
                { $sort: { at: 1 } },
                {
                    $group: {
                        _id: { $toLower: "$query" },
                        query: { $last: "$query" },
                        count: { $sum: 1 },
                        users: { $addToSet: "$domain_user" },
                        results: { $last: "$results" },
                        last_at: { $max: "$at" },
                    },
                },
                { $project: { query: 1, count: 1, users: { $size: "$users" }, results: 1, last_at: 1 } },
                { $sort: { count: -1, last_at: -1 } },
                { $limit: 300 },
            ]),
            FaqEvent.aggregate([
                { $match: { ...match, event: "item" } },
                { $sort: { at: 1 } },
                {
                    $group: {
                        _id: "$faq_id",
                        views: { $sum: 1 },
                        users: { $addToSet: "$domain_user" },
                        question: { $last: "$question" },
                        topic: { $last: "$topic" },
                    },
                },
                { $project: { views: 1, users: { $size: "$users" }, question: 1, topic: 1 } },
                { $sort: { views: -1 } },
                { $limit: 15 },
            ]),
            FaqEvent.aggregate([
                { $match: { event: "open", at: { $gte: dailySince } } },
                {
                    $group: {
                        _id: { $dateToString: { format: "%Y-%m-%d", date: "$at", timezone: "+03:00" } },
                        opens: { $sum: 1 },
                        users: { $addToSet: "$domain_user" },
                    },
                },
                { $project: { opens: 1, users: { $size: "$users" } } },
            ]),
            AiConversation.aggregate([
                { $match: turnMatch },
                { $unwind: "$turns" },
                { $match: turnMatch },
                {
                    $group: {
                        _id: "$domain_user",
                        user_id: { $last: "$user_id" },
                        name: { $last: "$name" },
                        department: { $max: "$department" },
                        position: { $max: "$position" },
                        job_grade: { $max: "$job_grade" },
                        employment_date: { $max: "$employment_date" },
                        questions: { $sum: 1 },
                        answered: turnIs("answered"),
                        failed: turnIs("failed"),
                        stopped: turnIs("stopped"),
                        conversations: { $addToSet: "$_id" },
                        answer_ms: {
                            $sum: { $cond: [{ $eq: ["$turns.status", "answered"] }, { $ifNull: ["$turns.ms", 0] }, 0] },
                        },
                        last_at: { $max: "$turns.at" },
                    },
                },
                { $addFields: { conversations: { $size: "$conversations" } } },
            ]),
            AiConversation.aggregate([
                { $match: { "turns.at": { $gte: dailySince } } },
                { $unwind: "$turns" },
                { $match: { "turns.at": { $gte: dailySince } } },
                {
                    $group: {
                        _id: { $dateToString: { format: "%Y-%m-%d", date: "$turns.at", timezone: "+03:00" } },
                        questions: { $sum: 1 },
                        users: { $addToSet: "$domain_user" },
                    },
                },
                { $project: { questions: 1, users: { $size: "$users" } } },
            ]),
            User.countDocuments({ user: { $nin: [null, ""] } }),
        ]);

        // One row per employee who used help in the range.
        const people = new Map();
        const person = (row) => {
            const p = people.get(row._id) || {
                domain_user: row._id,
                user_id: row.user_id,
                name: row.name || row._id,
                department: row.department || "",
                position: row.position || "",
                job_grade: row.job_grade || "",
                employment_date: row.employment_date || "",
                opens: 0,
                searches: 0,
                items: 0,
                ai_questions: 0,
                ai_conversations: 0,
                ai_failed: 0,
                last_at: null,
            };
            ["department", "position", "job_grade", "employment_date"].forEach((k) => {
                if (!p[k] && row[k]) p[k] = row[k];
            });
            if (!p.last_at || (row.last_at && row.last_at > p.last_at)) p.last_at = row.last_at;
            people.set(row._id, p);
            return p;
        };
        helpRows.forEach((r) => {
            const p = person(r);
            p.opens = r.opens;
            p.searches = r.searches;
            p.items = r.items;
        });
        let aiAnswered = 0;
        let aiFailed = 0;
        let aiStopped = 0;
        let aiConversations = 0;
        let answerMs = 0;
        aiRows.forEach((r) => {
            const p = person(r);
            p.ai_questions = r.questions;
            p.ai_conversations = r.conversations;
            p.ai_failed = r.failed;
            aiAnswered += r.answered;
            aiFailed += r.failed;
            aiStopped += r.stopped;
            aiConversations += r.conversations;
            answerMs += r.answer_ms;
        });

        // Activity logged while HRIS was down has no department yet: look the
        // employee up now (cached, so repeat views cost nothing).
        const missing = [...people.values()].filter((p) => !p.department && p.user_id).slice(0, 300);
        for (let i = 0; i < missing.length; i += 8) {
            await Promise.all(
                missing.slice(i, i + 8).map(async (p) => {
                    const v = await viewerFor(p.user_id).catch(() => null);
                    if (!v) return;
                    p.name = v.name || p.name;
                    p.department = v.department;
                    p.position = p.position || v.position;
                    p.job_grade = p.job_grade || v.job_grade;
                    p.employment_date = p.employment_date || v.employment_date;
                })
            );
        }

        const now = Date.now();
        const list = [...people.values()].map((p) => {
            const exp = experienceOf(p.employment_date, now);
            const years = serviceYears(p.employment_date, now);
            return {
                ...p,
                user_id: undefined,
                experience: exp.key,
                service_years: years == null ? null : Math.round(years * 10) / 10,
            };
        });

        const expOrder = [...EXPERIENCE_BUCKETS.map((b) => b.key), "unknown"];
        const byExperience = groupUsers(
            list,
            (p) => p.experience,
            (p) => (EXPERIENCE_BUCKETS.find((b) => b.key === p.experience) || { label: UNKNOWN }).label
        ).sort((a, b) => expOrder.indexOf(a.key) - expOrder.indexOf(b.key));

        // Daily: employees who opened help, and Ask AI questions.
        const helpByDay = new Map(dailyHelp.map((r) => [r._id, r]));
        const aiByDay = new Map(dailyAi.map((r) => [r._id, r]));
        const daily = [];
        for (let t = dailySince.getTime(); t <= today.getTime(); t += DAY_MS) {
            const day = eatDay(new Date(t));
            const h = helpByDay.get(day);
            const a = aiByDay.get(day);
            daily.push({
                day,
                users: h ? h.users : 0,
                opens: h ? h.opens : 0,
                questions: a ? a.questions : 0,
                ai_users: a ? a.users : 0,
            });
        }

        // Current wording of the most-read questions (they may have been edited).
        const ids = itemRows.map((r) => r._id).filter(Boolean);
        const current = new Map(
            (await Faq.find({ _id: { $in: ids } }).select("question").lean()).map((f) => [String(f._id), f.question])
        );

        const searches = searchRows.map((r) => ({
            query: r.query,
            count: r.count,
            users: r.users,
            results: r.results,
            last_at: r.last_at,
        }));
        const aiQuestions = aiAnswered + aiFailed + aiStopped;

        return res.json({
            error: false,
            data: {
                range: rangeKey,
                since: since ? eatDay(since) : null,
                generated_at: new Date().toISOString(),
                totals: {
                    portal_users: portalUsers,
                    users: list.length,
                    help_users: list.filter((p) => p.opens > 0).length,
                    opens: list.reduce((s, p) => s + p.opens, 0),
                    search_users: list.filter((p) => p.searches > 0).length,
                    searches: list.reduce((s, p) => s + p.searches, 0),
                    item_views: list.reduce((s, p) => s + p.items, 0),
                    ai_users: list.filter((p) => p.ai_questions > 0).length,
                    ai_conversations: aiConversations,
                    ai_questions: aiQuestions,
                    ai_answered: aiAnswered,
                    ai_failed: aiFailed,
                    ai_stopped: aiStopped,
                    ai_avg_seconds: aiAnswered ? Math.round(answerMs / aiAnswered / 100) / 10 : null,
                },
                daily,
                by_department: groupUsers(list, (p) => p.department || UNKNOWN),
                by_position: groupUsers(list, (p) => p.position || UNKNOWN),
                by_experience: byExperience,
                top_searches: searches.slice(0, 20),
                unanswered_searches: searches.filter((s) => s.results === 0).slice(0, 20),
                top_items: itemRows.map((r) => ({
                    faq_id: r._id,
                    question: current.get(String(r._id)) || r.question || "(deleted question)",
                    topic: r.topic || "",
                    views: r.views,
                    users: r.users,
                })),
                people: list.sort((a, b) => (b.last_at || 0) - (a.last_at || 0)).slice(0, 1000),
            },
        });
    } catch (error) {
        return fail(res, "GET /admin/summary", error);
    }
});

// ---------------------------------------------------------------------------
// Admin: Ask AI conversations
// ---------------------------------------------------------------------------

router.get("/admin/conversations", auth, roleCheck(["admin"]), async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
        const { since } = rangeOf(req.query.range);
        const offset = Math.max(0, Math.min(100000, parseInt(req.query.offset, 10) || 0));
        const limit = Math.max(1, Math.min(20, parseInt(req.query.limit, 10) || 5));
        const q = str(req.query.q, 100);
        const department = str(req.query.department, 200);

        const filter = {};
        if (since) filter.last_at = { $gte: since };
        if (department) filter.department = department === UNKNOWN ? { $in: [null, ""] } : department;
        if (q) {
            const rx = new RegExp(escapeRx(q), "i");
            filter.$or = [{ "turns.question": rx }, { "turns.answer": rx }, { name: rx }, { domain_user: rx }];
        }

        const [rows, total] = await Promise.all([
            AiConversation.find(filter).sort({ last_at: -1, _id: -1 }).skip(offset).limit(limit).lean(),
            AiConversation.countDocuments(filter),
        ]);
        const now = Date.now();
        return res.json({
            error: false,
            data: rows.map((c) => {
                const years = serviceYears(c.employment_date, now);
                return {
                    _id: c._id,
                    name: c.name || c.domain_user,
                    domain_user: c.domain_user,
                    employee_id: c.employee_id || "",
                    department: c.department || "",
                    position: c.position || "",
                    job_grade: c.job_grade || "",
                    service_years: years == null ? null : Math.round(years * 10) / 10,
                    started_at: c.started_at,
                    last_at: c.last_at,
                    turn_count: c.turn_count || (c.turns || []).length,
                    turns: (c.turns || []).map((t) => ({
                        at: t.at,
                        question: t.question,
                        answer: t.answer,
                        status: t.status,
                        error: t.error || "",
                        citations: t.citations || [],
                        ms: t.ms,
                    })),
                };
            }),
            total,
            offset,
            has_more: offset + rows.length < total,
        });
    } catch (error) {
        return fail(res, "GET /admin/conversations", error);
    }
});

export default router;
