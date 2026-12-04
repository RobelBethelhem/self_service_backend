import { Router } from "express";
import mongoose from "mongoose";
import multer from "multer";
import auth from "../../middleware/rms/auth.js";
import roleCheck from "../../middleware/rms/roleCheck.js";
import User from "../../models/rms/User.js";
import MarriageAllowance, { MA_ACTIVE, MA_STATUSES } from "../../models/rms/MarriageAllowance.js";
import MarriageAllowanceFile from "../../models/rms/MarriageAllowanceFile.js";
import MarriageAllowanceSettings from "../../models/rms/MarriageAllowanceSettings.js";
import MarriageAllowanceCounter from "../../models/rms/MarriageAllowanceCounter.js";
import PushNotificationService from "../../utils/rms/pushNotificationService.js";
import { getReportPool } from "../../utils/rms/hrisReportPool.js";
import { loadEmployeeIdentity } from "../../utils/rms/employeeProfile.js";
import { getPaymentApprovers, savePaymentApprovers } from "../../utils/rms/paymentApprovers.js";
import {
    DEFAULT_SETTINGS,
    GRADE_OPS,
    KNOWN_GRADES,
    eligibilityFor,
    earliestMarriageDate,
    readMarriageFields,
    sortGrades,
    todayEat,
} from "../../utils/rms/marriageAllowanceRules.js";

// Marriage allowance — Payment Request. See models/rms/MarriageAllowance.js
// for the statuses. Who may act:
//   Employee  files it; before the waiting period after hire is over the
//             portal can keep it and send it by itself on the first eligible day
//   HR        any admin                                check / return  "Checked by"
//   Approver  PaymentApprovers.approvers (<=2)       approve / return "Approved by"
//   Finance   PaymentApprovers.finance_users          approve (prints letter + certificate)
// Approvers and finance staff are shared with the other payment requests
// (utils/rms/paymentApprovers.js); this module's settings edit them there.
// Nobody acts on their own request, and whoever checked a request cannot also
// approve it. Every transition is one conditional update on the current
// status, so two people clicking at once cannot both act.
//
// Independent module: removing this file, the four MarriageAllowance* models,
// utils/rms/marriageAllowanceRules.js and the mount in server.js restores the
// previous behaviour 1:1.

const router = Router();

const MAX_FILE_BYTES = 5 * 1024 * 1024;

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 20 },
});

const withUpload = (req, res, next) =>
    upload.single("certificate")(req, res, (err) => {
        if (!err) return next();
        const message =
            err.code === "LIMIT_FILE_SIZE"
                ? "The certificate must be 5 MB or smaller."
                : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE"
                ? "Attach one file: the marriage certificate."
                : "The upload could not be read.";
        return res.status(400).json({ error: true, message });
    });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const str = (v, max = 1000) => String(v == null ? "" : v).trim().slice(0, max);
const isId = (v) => mongoose.Types.ObjectId.isValid(String(v || ""));
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ");

const normalizeLogin = (value) => {
    let login = String(value == null ? "" : value).trim();
    if (login.includes("\\")) login = login.slice(login.indexOf("\\") + 1);
    if (login.includes("@")) login = login.slice(0, login.indexOf("@"));
    return login.slice(0, 250).toLowerCase();
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDay = (day) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ""));
    return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : String(day || "");
};
const eatDayOf = (date) => todayEat(new Date(date).getTime());

// Sniff the bytes rather than trust the browser's content type.
const fileMime = (buf) => {
    if (!buf || buf.length < 12) return null;
    if (buf.slice(0, 4).toString("latin1") === "%PDF") return "application/pdf";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
    if (buf[0] === 0x89 && buf.slice(1, 4).toString("latin1") === "PNG") return "image/png";
    if (buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") {
        return "image/webp";
    }
    return null;
};

const whoAmI = async (req) => {
    const u = await User.findById(req.user._id).select("user first_name last_name employee_id").lean();
    const login = u ? normalizeLogin(u.user) : "";
    if (!login) return null;
    return { id: u._id, login, name: fullName(u) || login, employee_id: u.employee_id || "" };
};

// The employee as HRIS has them today — the source of truth.
// -> { who } or { status, message }
const hrisIdentity = async (login, employeeId) => {
    let who;
    try {
        who = await loadEmployeeIdentity(await getReportPool(), login, employeeId);
    } catch (e) {
        console.error("[marriage-allowance] HRIS lookup failed:", e.message);
        return {
            status: 503,
            message: "HRIS could not be reached to confirm your details. Please try again in a moment.",
        };
    }
    if (!who || !who.name) {
        return { status: 404, message: "Your record was not found in HRIS. Please contact the HR team." };
    }
    return { who };
};

const identityFields = (who) => ({
    employee_name: who.name,
    employee_id: who.employee_id,
    department: who.department,
    position: who.position,
    job_grade: who.job_grade,
    gender: who.gender,
    employment_date: who.employment_date,
});

const getSettings = async () => {
    const [s, shared] = await Promise.all([
        MarriageAllowanceSettings.findOne({ key: "default" }).lean(),
        getPaymentApprovers(),
    ]);
    return { ...DEFAULT_SETTINGS, ...(s || {}), approvers: shared.approvers, finance_users: shared.finance_users };
};

const flagsFor = (req, me, settings) => ({
    hr: (req.user.roles || []).includes("admin"),
    approver: (settings.approvers || []).includes(me.login),
    finance: (settings.finance_users || []).includes(me.login),
});

const STAFF_STATUSES = {
    approver: ["pending_approval", "pending_finance", "completed"],
    finance: ["pending_finance", "completed"],
};

const canView = (r, me, flags) =>
    r.domain_user === me.login ||
    flags.hr ||
    r.approved_by === me.login ||
    r.finance_by === me.login ||
    (r.last_return && r.last_return.by === me.login) ||
    (flags.approver && STAFF_STATUSES.approver.includes(r.status)) ||
    (flags.finance && STAFF_STATUSES.finance.includes(r.status));

const usersByLogin = async (logins) => {
    const unique = [...new Set(logins.filter(Boolean))];
    if (!unique.length) return [];
    return User.find({ user: { $in: unique.map((l) => new RegExp(`^${escapeRx(l)}$`, "i")) } })
        .select("_id user first_name last_name")
        .lean();
};

const namesFor = async (logins) => {
    const users = await usersByLogin(logins);
    const map = new Map(users.map((u) => [normalizeLogin(u.user), fullName(u) || u.user]));
    return (login) => map.get(login) || login;
};

const fail = (res, where, error) => {
    console.error(`[marriage-allowance] ${where} error:`, error);
    return res.status(500).json({ error: true, message: "Internal Server Error" });
};

// ---------------------------------------------------------------------------
// Push notifications — best effort, never block or fail the request.
// ---------------------------------------------------------------------------

const MY_URL = "/payment-request/marriage-allowance";
const INBOX_URL = "/payment-request/marriage-allowance/inbox";

const payload = (title, body, url) => ({
    title,
    body,
    icon: "/zbss/favicon.ico",
    badge: "/zbss/favicon.ico",
    data: { type: "marriage_allowance", url, timestamp: new Date().toISOString() },
});

const notifyUserId = (userId, p) => {
    if (!userId) return;
    Promise.resolve(PushNotificationService.sendToUser(userId, p)).catch((e) =>
        console.error("[marriage-allowance] push failed:", e.message)
    );
};

const notifyLogins = (logins, p) => {
    usersByLogin(logins)
        .then((users) => users.forEach((u) => notifyUserId(u._id, p)))
        .catch((e) => console.error("[marriage-allowance] push lookup failed:", e.message));
};

const notifyHr = (p) => {
    Promise.resolve(PushNotificationService.sendToRole("admin", p)).catch((e) =>
        console.error("[marriage-allowance] push to HR failed:", e.message)
    );
};

const announceSubmitted = (r, auto) => {
    notifyHr(
        payload(
            "Marriage allowance to check",
            `${r.employee_name} (${r.reference_number})${auto ? " — sent automatically on the eligible day" : ""}.`,
            INBOX_URL
        )
    );
    if (auto) {
        notifyUserId(
            r.user_id,
            payload(
                "Marriage allowance sent to HR",
                `Your waiting period is over: your request was sent to HR as ${r.reference_number}.`,
                MY_URL
            )
        );
    }
};

// ---------------------------------------------------------------------------
// Scheduled requests: sent to HR on the first eligible day
// ---------------------------------------------------------------------------

const SYSTEM = { by: "system", by_name: "Self Service Portal", role: "system" };

let sweeping = null;
let lastSweep = 0;

// Sends every scheduled request whose day has come. Runs at start-up, every
// hour, and (throttled) whenever someone opens a marriage allowance page — so
// an idle IIS worker that was asleep on the day still sends it on next use.
export const sweepScheduled = () => {
    if (sweeping) return sweeping;
    sweeping = (async () => {
        const today = todayEat();
        const due = await MarriageAllowance.find({ status: "scheduled", scheduled_for: { $lte: today } })
            .sort({ scheduled_for: 1 })
            .limit(200)
            .lean();
        if (!due.length) return 0;

        let pool;
        try {
            pool = await getReportPool();
        } catch (e) {
            console.error("[marriage-allowance] scheduled send waits for HRIS:", e.message);
            return 0;
        }

        let sent = 0;
        for (const r of due) {
            try {
                const who = await loadEmployeeIdentity(pool, r.domain_user, r.employee_id);
                const now = new Date();
                if (who && who.terminated) {
                    const cancelled = await MarriageAllowance.findOneAndUpdate(
                        { _id: r._id, status: "scheduled" },
                        {
                            $set: { status: "cancelled", updated_at: now },
                            $push: {
                                history: {
                                    at: now,
                                    ...SYSTEM,
                                    action: "cancelled",
                                    note: "Not sent: HRIS shows the employee has left the bank.",
                                },
                            },
                        },
                        { new: true }
                    ).lean();
                    if (cancelled) console.log(`[marriage-allowance] scheduled request ${r._id} cancelled (left the bank)`);
                    continue;
                }

                const reference = await MarriageAllowanceCounter.getNextReference();
                const updated = await MarriageAllowance.findOneAndUpdate(
                    { _id: r._id, status: "scheduled" },
                    {
                        $set: {
                            status: "pending_check",
                            reference_number: reference,
                            submitted_at: now,
                            updated_at: now,
                            ...(who && who.name ? identityFields(who) : {}),
                        },
                        $unset: { scheduled_for: "" },
                        $push: {
                            history: {
                                at: now,
                                ...SYSTEM,
                                action: "auto_submitted",
                                note: `Sent automatically: the ${r.required_days}-day waiting period after the date of hire ended on ${fmtDay(r.eligible_on)}.`,
                            },
                        },
                    },
                    { new: true }
                ).lean();
                if (updated) {
                    sent += 1;
                    announceSubmitted(updated, true);
                }
            } catch (e) {
                console.error(`[marriage-allowance] scheduled send of ${r._id} failed:`, e.message);
            }
        }
        if (sent) console.log(`[marriage-allowance] sent ${sent} scheduled request(s) to HR`);
        return sent;
    })().finally(() => {
        sweeping = null;
        lastSweep = Date.now();
    });
    return sweeping;
};

const sweepSoon = () => {
    if (sweeping || Date.now() - lastSweep < 5 * 60 * 1000) return;
    sweepScheduled().catch((e) => console.error("[marriage-allowance] sweep failed:", e.message));
};

let timer = null;
export const startScheduler = () => {
    if (timer) return;
    const run = () => sweepScheduled().catch((e) => console.error("[marriage-allowance] sweep failed:", e.message));
    setTimeout(run, 60 * 1000).unref?.();
    timer = setInterval(run, 60 * 60 * 1000);
    timer.unref?.();
};

// ---------------------------------------------------------------------------
// Employee
// ---------------------------------------------------------------------------

const activeOf = (login) =>
    MarriageAllowance.findOne({ domain_user: login, status: { $in: MA_ACTIVE } })
        .select("-history")
        .lean();

const windowInfo = (settings, today) => ({
    window_months: settings.window_months,
    earliest_marriage_date: earliestMarriageDate(today, settings.window_months),
});

// Who the employee is in HRIS, whether the waiting period after hire is over,
// and any request already in progress — everything the form needs.
router.get("/me", auth, roleCheck(["user", "admin"]), async (req, res) => {
    res.set("Cache-Control", "no-store");
    sweepSoon();
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(404).json({ error: true, message: "Your portal account has no domain user." });
        const hris = await hrisIdentity(me.login, me.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const { who } = hris;
        const settings = await getSettings();
        const today = todayEat();
        return res.json({
            error: false,
            data: {
                employee: {
                    name: who.name,
                    employee_id: who.employee_id,
                    position: who.position,
                    department: who.department,
                    job_grade: who.job_grade,
                    gender: who.gender,
                    employment_date: who.employment_date,
                    terminated: who.terminated,
                    source: "HRIS",
                },
                eligibility: eligibilityFor(who, settings, today),
                rules: windowInfo(settings, today),
                active: await activeOf(me.login),
                today,
            },
        });
    } catch (error) {
        return fail(res, "GET /me", error);
    }
});

router.get("/mine", auth, roleCheck(["user", "admin"]), async (req, res) => {
    sweepSoon();
    try {
        const me = await whoAmI(req);
        if (!me) return res.json({ error: false, data: [] });
        const rows = await MarriageAllowance.find({ domain_user: me.login }).sort({ filed_at: -1 }).lean();
        return res.json({ error: false, data: rows });
    } catch (error) {
        return fail(res, "GET /mine", error);
    }
});

const readCertificate = (file) => {
    if (!file) return { message: "Please attach the marriage certificate (PDF or a photo)." };
    const mime = fileMime(file.buffer);
    if (!mime) return { message: `"${str(file.originalname, 80)}" is not a PDF, JPG, PNG or WEBP file.` };
    return { file: { filename: str(file.originalname, 200) || "marriage-certificate", mime, size: file.size, buffer: file.buffer } };
};

const storeCertificate = async (requestId, file, by) => {
    const doc = await MarriageAllowanceFile.create({
        request_id: requestId,
        filename: file.filename,
        mime: file.mime,
        size: file.size,
        data: file.buffer,
        uploaded_by: by,
    });
    return { file_id: doc._id, filename: doc.filename, mime: doc.mime, size: doc.size, uploaded_at: doc.uploaded_at };
};

// File a request. Before the waiting period after hire is over it is refused
// with code "not_eligible" and the days left — unless `schedule` is "true":
// then the portal keeps it and sends it to HR by itself on the eligible day.
router.post("/", auth, roleCheck(["user", "admin"]), withUpload, async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(404).json({ error: true, message: "Your portal account has no domain user." });

        const hris = await hrisIdentity(me.login, me.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const { who } = hris;
        if (who.terminated) {
            return res.status(403).json({ error: true, message: "HRIS shows you have left the bank." });
        }

        const active = await activeOf(me.login);
        if (active) {
            return res.status(409).json({
                error: true,
                message:
                    active.status === "scheduled"
                        ? `You already have a marriage allowance request scheduled for ${fmtDay(active.scheduled_for)}.`
                        : `You already have a marriage allowance request in progress (${active.reference_number}).`,
            });
        }

        const settings = await getSettings();
        const today = todayEat();
        const read = readMarriageFields(req.body || {}, settings.window_months, today, today);
        if (!read.fields) return res.status(400).json({ error: true, message: read.message, code: read.code });

        const cert = readCertificate(req.file);
        if (!cert.file) return res.status(400).json({ error: true, message: cert.message });

        const eligibility = eligibilityFor(who, settings, today);
        if (!eligibility.known) {
            return res.status(409).json({
                error: true,
                message: "HRIS has no date of hire for you, so eligibility cannot be checked. Please contact the HR team.",
            });
        }

        const schedule = String((req.body || {}).schedule) === "true";
        if (!eligibility.eligible && !schedule) {
            const d = eligibility.days_left;
            return res.status(409).json({
                error: true,
                code: "not_eligible",
                message: `The marriage allowance can be requested ${eligibility.required_days} days after your date of hire (${fmtDay(eligibility.employment_date)}). You have ${d} day${d === 1 ? "" : "s"} left: please send it again on or after ${fmtDay(eligibility.eligible_on)}, or let the portal send it for you on that day.`,
                data: eligibility,
            });
        }

        const now = new Date();
        const _id = new mongoose.Types.ObjectId();
        const certificate = await storeCertificate(_id, cert.file, me.login);
        const base = {
            _id,
            user_id: me.id,
            domain_user: me.login,
            ...identityFields(who),
            required_days: eligibility.required_days,
            eligibility_rule: eligibility.rule.label,
            eligible_on: eligibility.eligible_on,
            ...read.fields,
            marriage_window_months: settings.window_months,
            certificate,
            filed_at: now,
            updated_at: now,
        };

        try {
            if (!eligibility.eligible) {
                const doc = await MarriageAllowance.create({
                    ...base,
                    status: "scheduled",
                    scheduled_for: eligibility.eligible_on,
                    history: [
                        {
                            at: now,
                            by: me.login,
                            by_name: me.name,
                            role: "employee",
                            action: "scheduled",
                            note: `To be sent automatically on ${fmtDay(eligibility.eligible_on)}.`,
                        },
                    ],
                });
                return res.status(201).json({
                    error: false,
                    message: `Scheduled. The portal will send your request to HR by itself on ${fmtDay(eligibility.eligible_on)}, when your ${eligibility.required_days}-day waiting period is over.`,
                    data: doc.toObject(),
                });
            }

            const doc = await MarriageAllowance.create({
                ...base,
                status: "pending_check",
                reference_number: await MarriageAllowanceCounter.getNextReference(),
                submitted_at: now,
                history: [{ at: now, by: me.login, by_name: me.name, role: "employee", action: "submitted" }],
            });
            announceSubmitted(doc, false);
            return res.status(201).json({
                error: false,
                message: `Sent to HR as ${doc.reference_number}.`,
                data: doc.toObject(),
            });
        } catch (e) {
            await MarriageAllowanceFile.deleteOne({ _id: certificate.file_id }).catch(() => {});
            throw e;
        }
    } catch (error) {
        return fail(res, "POST /", error);
    }
});

// Fix a returned request and send it again — back to HR. The marriage date is
// measured from the day it was first filed.
router.put("/:id", auth, roleCheck(["user", "admin"]), withUpload, async (req, res) => {
    try {
        const { id } = req.params;
        if (!isId(id)) return res.status(400).json({ error: true, message: "A valid request id is required" });
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });

        const current = await MarriageAllowance.findById(id).lean();
        if (!current || current.domain_user !== me.login) {
            return res.status(404).json({ error: true, message: "Request not found" });
        }
        if (current.status !== "returned") {
            return res.status(409).json({ error: true, message: "Only a request returned to you can be changed." });
        }

        const windowMonths = current.marriage_window_months || (await getSettings()).window_months;
        const read = readMarriageFields(req.body || {}, windowMonths, eatDayOf(current.filed_at), todayEat());
        if (!read.fields) return res.status(400).json({ error: true, message: read.message, code: read.code });

        let certificate = null;
        if (req.file) {
            const cert = readCertificate(req.file);
            if (!cert.file) return res.status(400).json({ error: true, message: cert.message });
            certificate = await storeCertificate(current._id, cert.file, me.login);
        }

        const now = new Date();
        const updated = await MarriageAllowance.findOneAndUpdate(
            { _id: current._id, status: "returned" },
            {
                $set: {
                    ...read.fields,
                    ...(certificate ? { certificate } : {}),
                    status: "pending_check",
                    submitted_at: now,
                    updated_at: now,
                },
                $push: {
                    history: {
                        at: now,
                        by: me.login,
                        by_name: me.name,
                        role: "employee",
                        action: "resubmitted",
                        note: str(req.body && req.body.note, 500),
                    },
                },
            },
            { new: true }
        ).lean();
        if (!updated) {
            if (certificate) await MarriageAllowanceFile.deleteOne({ _id: certificate.file_id }).catch(() => {});
            return res.status(409).json({ error: true, message: "This request was just changed. Please reload." });
        }
        if (certificate && current.certificate && current.certificate.file_id) {
            await MarriageAllowanceFile.deleteOne({ _id: current.certificate.file_id }).catch(() => {});
        }
        notifyHr(payload("Marriage allowance sent again", `${updated.employee_name} (${updated.reference_number}).`, INBOX_URL));
        return res.json({ error: false, message: "Sent to HR again.", data: updated });
    } catch (error) {
        return fail(res, "PUT /:id", error);
    }
});

router.post("/:id/withdraw", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const { id } = req.params;
        if (!isId(id)) return res.status(400).json({ error: true, message: "A valid request id is required" });
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });

        const now = new Date();
        const updated = await MarriageAllowance.findOneAndUpdate(
            { _id: id, domain_user: me.login, status: { $in: ["scheduled", "pending_check", "returned"] } },
            {
                $set: { status: "withdrawn", updated_at: now },
                $unset: { scheduled_for: "" },
                $push: {
                    history: {
                        at: now,
                        by: me.login,
                        by_name: me.name,
                        role: "employee",
                        action: "withdrawn",
                        note: str(req.body && req.body.note, 500),
                    },
                },
            },
            { new: true }
        ).lean();
        if (!updated) {
            return res.status(409).json({
                error: true,
                message: "Only a scheduled request, one still with HR, or one returned to you can be withdrawn.",
            });
        }
        return res.json({ error: false, message: "Request withdrawn.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/withdraw", error);
    }
});

// ---------------------------------------------------------------------------
// Sidebar, inbox
// ---------------------------------------------------------------------------

router.get("/context", auth, roleCheck(["user", "admin"]), async (req, res) => {
    sweepSoon();
    try {
        const me = await whoAmI(req);
        const settings = await getSettings();
        const flags = me ? flagsFor(req, me, settings) : { hr: false, approver: false, finance: false };
        const count = (on, status) => (on ? MarriageAllowance.countDocuments({ status }) : 0);
        const [check, approval, finance] = await Promise.all([
            count(flags.hr, "pending_check"),
            count(flags.approver, "pending_approval"),
            count(flags.finance, "pending_finance"),
        ]);
        return res.json({
            error: false,
            data: {
                flags,
                pending: { check, approval, finance },
                approvers_configured: (settings.approvers || []).length > 0,
                finance_configured: (settings.finance_users || []).length > 0,
            },
        });
    } catch (error) {
        return fail(res, "GET /context", error);
    }
});

// view: check | approval | finance; scope: pending (waiting, oldest first) | all
router.get("/queue", auth, roleCheck(["user", "admin"]), async (req, res) => {
    sweepSoon();
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });
        const flags = flagsFor(req, me, await getSettings());
        const view = str(req.query.view, 20);
        const pending = req.query.scope !== "all";

        let filter;
        if (view === "check" && flags.hr) {
            filter = pending ? { status: "pending_check" } : {};
            if (!pending && MA_STATUSES.includes(req.query.status)) filter.status = req.query.status;
        } else if (view === "approval" && (flags.approver || !pending)) {
            filter = pending
                ? { status: "pending_approval" }
                : flags.approver
                ? { $or: [{ status: "pending_approval" }, { approved_by: me.login }, { "last_return.by": me.login }] }
                : { $or: [{ approved_by: me.login }, { "last_return.by": me.login }] };
        } else if (view === "finance" && (flags.finance || !pending)) {
            filter = pending
                ? { status: "pending_finance" }
                : flags.finance
                ? { status: { $in: ["pending_finance", "completed"] } }
                : { finance_by: me.login };
        } else {
            return res.status(403).json({ error: true, message: "You are not authorized" });
        }

        const rows = await MarriageAllowance.find(filter)
            .select("-history")
            .sort(pending ? { submitted_at: 1 } : { updated_at: -1 })
            .limit(500)
            .lean();
        return res.json({ error: false, data: rows });
    } catch (error) {
        return fail(res, "GET /queue", error);
    }
});

// ---------------------------------------------------------------------------
// Admin settings
// ---------------------------------------------------------------------------

const parseList = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v !== "string" || !v.trim()) return [];
    try {
        const parsed = JSON.parse(v);
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return v.split(",");
    }
};

router.get("/admin/settings", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const s = await getSettings();
        const nameOf = await namesFor([...(s.approvers || []), ...(s.finance_users || [])]);
        return res.json({
            error: false,
            data: {
                window_months: s.window_months,
                default_days: s.default_days,
                position_days: s.position_days,
                position_keywords: s.position_keywords || [],
                grade_rules: (s.grade_rules || []).map((r) => ({ grade: r.grade, op: r.op, days: r.days })),
                approvers: (s.approvers || []).map((u) => ({ user: u, name: nameOf(u) })),
                finance_users: (s.finance_users || []).map((u) => ({ user: u, name: nameOf(u) })),
                updated_by: s.updated_by || "",
                updated_at: s.updated_at || null,
            },
        });
    } catch (error) {
        return fail(res, "GET /admin/settings", error);
    }
});

const wholeNumber = (v, min, max) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

router.put("/admin/settings", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const body = req.body || {};
        const bad = (message) => res.status(400).json({ error: true, message });

        const window_months = wholeNumber(body.window_months, 1, 60);
        if (window_months == null) return bad("The marriage date window must be 1 to 60 months.");
        const default_days = wholeNumber(body.default_days, 0, 3650);
        if (default_days == null) return bad("The standard waiting period must be 0 to 3650 days.");
        const position_days = wholeNumber(body.position_days, 0, 3650);
        if (position_days == null) return bad("The waiting period for the listed positions must be 0 to 3650 days.");

        const position_keywords = [
            ...new Set(parseList(body.position_keywords).map((k) => str(k, 60).replace(/\s+/g, " ")).filter(Boolean)),
        ];
        if (position_keywords.length > 20) return bad("List at most 20 position words.");

        const rules = parseList(body.grade_rules);
        if (rules.length > 20) return bad("Add at most 20 job grade rules.");
        const grade_rules = [];
        for (const r of rules) {
            const grade = str(r && r.grade, 40);
            const op = str(r && r.op, 20);
            const days = wholeNumber(r && r.days, 0, 3650);
            if (!grade) return bad("Every job grade rule needs a grade.");
            if (!GRADE_OPS.includes(op)) return bad("Every job grade rule needs at or above, at or below, or exactly.");
            if (days == null) return bad("Every job grade rule needs a number of days from 0 to 3650.");
            grade_rules.push({ grade, op, days });
        }

        const approvers = [...new Set(parseList(body.approvers).map(normalizeLogin).filter(Boolean))];
        if (approvers.length > 2) return bad("Choose at most two approvers.");
        const finance_users = [...new Set(parseList(body.finance_users).map(normalizeLogin).filter(Boolean))];
        if (finance_users.length > 20) return bad("Choose at most 20 finance staff.");

        const known = new Set((await usersByLogin([...approvers, ...finance_users])).map((u) => normalizeLogin(u.user)));
        const unknown = [...approvers, ...finance_users].filter((l) => !known.has(l));
        if (unknown.length) return bad(`Not a portal user: ${unknown.join(", ")}`);

        const me = await whoAmI(req);
        await savePaymentApprovers({ approvers, finance_users }, me ? me.login : "");
        await MarriageAllowanceSettings.findOneAndUpdate(
            { key: "default" },
            {
                $set: {
                    window_months,
                    default_days,
                    position_days,
                    position_keywords,
                    grade_rules,
                    updated_by: me ? me.login : "",
                    updated_at: new Date(),
                },
            },
            { upsert: true, new: true, runValidators: true }
        );
        return res.json({ error: false, message: "Settings saved." });
    } catch (error) {
        return fail(res, "PUT /admin/settings", error);
    }
});

// Job grades as HRIS names them, lowest first, for the rule dropdowns.
router.get("/admin/grades", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        let names = [];
        let source = "HRIS";
        try {
            const pool = await getReportPool();
            const result = await pool.request().query("SELECT Name FROM dbo.luJobGrade WHERE Name IS NOT NULL");
            names = (result.recordset || []).map((r) => String(r.Name).replace(/\s+/g, " ").trim());
        } catch (e) {
            console.error("[marriage-allowance] grade list from HRIS failed:", e.message);
        }
        if (!names.length) {
            names = KNOWN_GRADES;
            source = "built-in list";
        }
        return res.json({ error: false, data: sortGrades(names), source });
    } catch (error) {
        return fail(res, "GET /admin/grades", error);
    }
});

router.get("/admin/users/search", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const q = str(req.query.q, 60);
        if (q.length < 2) return res.json({ error: false, data: [] });
        const rx = new RegExp(escapeRx(q), "i");
        const users = await User.find({ $or: [{ user: rx }, { first_name: rx }, { last_name: rx }] })
            .select("user first_name last_name")
            .limit(20)
            .lean();
        return res.json({
            error: false,
            data: users.map((u) => ({ user: normalizeLogin(u.user), name: fullName(u) })),
        });
    } catch (error) {
        return fail(res, "GET /admin/users/search", error);
    }
});

// ---------------------------------------------------------------------------
// One request
// ---------------------------------------------------------------------------

const loadForViewer = async (req, res) => {
    const { id } = req.params;
    if (!isId(id)) {
        res.status(400).json({ error: true, message: "A valid request id is required" });
        return null;
    }
    const me = await whoAmI(req);
    if (!me) {
        res.status(403).json({ error: true, message: "You are not authorized" });
        return null;
    }
    const settings = await getSettings();
    const flags = flagsFor(req, me, settings);
    const request = await MarriageAllowance.findById(id).lean();
    if (!request || !canView(request, me, flags)) {
        res.status(404).json({ error: true, message: "Request not found" });
        return null;
    }
    return { me, flags, settings, request };
};

router.get("/:id", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, flags, request } = found;
        const own = request.domain_user === me.login;
        const data = { ...request };
        // What this viewer may do now; the decision routes check it again.
        data.can = {
            own,
            check: flags.hr && !own && request.status === "pending_check",
            approve:
                flags.approver && !own && request.status === "pending_approval" && request.checked_by !== me.login,
            return_approval: flags.approver && !own && request.status === "pending_approval",
            finance: flags.finance && !own && request.status === "pending_finance",
            letter:
                (flags.hr || flags.approver || flags.finance) &&
                ["pending_finance", "completed"].includes(request.status),
            checked_by_me: request.checked_by === me.login,
        };
        // Staff see any earlier marriage allowance of the same employee.
        if (!own) {
            data.previous = await MarriageAllowance.find({
                domain_user: request.domain_user,
                _id: { $ne: request._id },
                status: { $in: ["completed", "pending_finance", "pending_approval", "pending_check"] },
            })
                .select("reference_number status marriage_date submitted_at finance_at")
                .sort({ submitted_at: -1 })
                .lean();
        }
        return res.json({ error: false, data });
    } catch (error) {
        return fail(res, "GET /:id", error);
    }
});

router.get("/:id/certificate", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const att = found.request.certificate;
        const file = att && att.file_id && (await MarriageAllowanceFile.findById(att.file_id).lean());
        if (!file) return res.status(404).json({ error: true, message: "File not found" });

        const safeName = (file.filename || "marriage-certificate").replace(/[\r\n"]/g, "");
        res.set({
            "Content-Type": file.mime || "application/octet-stream",
            "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(safeName)}`,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        });
        return res.send(Buffer.from(file.data.buffer || file.data));
    } catch (error) {
        return fail(res, "GET /:id/certificate", error);
    }
});

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

const ownRefused = (res) =>
    res.status(403).json({ error: true, message: "You cannot act on your own request. Someone else must handle it." });

const readDecision = (req, res) => {
    const decision = str(req.body && req.body.decision, 10);
    const note = str(req.body && req.body.note, 1000);
    if (!["approve", "return"].includes(decision)) {
        res.status(400).json({ error: true, message: "Decision must be approve or return" });
        return null;
    }
    if (decision === "return" && note.length < 3) {
        res.status(400).json({ error: true, message: "Please write why the request is being returned." });
        return null;
    }
    return { decision, note };
};

const transition = (id, from, set, entry) =>
    MarriageAllowance.findOneAndUpdate(
        { _id: id, status: from },
        { $set: { ...set, updated_at: entry.at }, $push: { history: entry } },
        { new: true }
    ).lean();

const raced = (res) => res.status(409).json({ error: true, message: "This request was just handled by someone else." });

const returnTo = async (res, r, me, role, note, now) => {
    const updated = await transition(
        r._id,
        r.status,
        { status: "returned", last_return: { role, by: me.login, by_name: me.name, reason: note, at: now } },
        { at: now, by: me.login, by_name: me.name, role, action: "returned", note }
    );
    if (!updated) return raced(res);
    notifyUserId(
        r.user_id,
        payload("Marriage allowance returned", `${r.reference_number}: ${note}`.slice(0, 180), MY_URL)
    );
    return res.json({ error: false, message: "Returned to the employee.", data: updated });
};

// HR (any admin) checks the request: approve -> to the approvers ("Checked by").
router.post("/:id/check-decision", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, request: r, settings } = found;
        if (r.domain_user === me.login) return ownRefused(res);
        if (r.status !== "pending_check") {
            return res.status(409).json({ error: true, message: "This request is no longer waiting for HR." });
        }
        const d = readDecision(req, res);
        if (!d) return undefined;
        const now = new Date();
        if (d.decision === "return") return returnTo(res, r, me, "hr", d.note, now);

        if (!(settings.approvers || []).length) {
            return res.status(409).json({
                error: true,
                message: "Choose the approvers in Marriage Allowance settings before checking requests.",
            });
        }
        // Today's HRIS record for the approver, Finance and the letter. HRIS
        // being down does not hold the check up: the details from filing stay.
        const hris = await hrisIdentity(r.domain_user, r.employee_id);
        const fresh = hris.who ? identityFields(hris.who) : {};
        const updated = await transition(
            r._id,
            "pending_check",
            { status: "pending_approval", checked_by: me.login, checked_by_name: me.name, checked_at: now, ...fresh },
            { at: now, by: me.login, by_name: me.name, role: "hr", action: "checked", note: d.note }
        );
        if (!updated) return raced(res);
        notifyUserId(r.user_id, payload("Marriage allowance checked by HR", `${r.reference_number} is now with the approver.`, MY_URL));
        notifyLogins(
            settings.approvers.filter((l) => l !== me.login),
            payload("Marriage allowance to approve", `${updated.employee_name} (${r.reference_number}).`, INBOX_URL)
        );
        return res.json({ error: false, message: "Checked and sent for approval.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/check-decision", error);
    }
});

// One of the approvers: approve -> to Finance with the letter ("Approved by").
router.post("/:id/approval-decision", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, flags, request: r, settings } = found;
        if (!flags.approver) return res.status(403).json({ error: true, message: "You are not an approver of marriage allowances." });
        if (r.domain_user === me.login) return ownRefused(res);
        if (r.status !== "pending_approval") {
            return res.status(409).json({ error: true, message: "This request is no longer waiting for approval." });
        }
        const d = readDecision(req, res);
        if (!d) return undefined;
        const now = new Date();
        if (d.decision === "return") return returnTo(res, r, me, "approver", d.note, now);

        if (r.checked_by === me.login) {
            return res.status(403).json({
                error: true,
                message: "You checked this request, so the other approver has to approve it.",
            });
        }
        if (!(settings.finance_users || []).length) {
            return res.status(409).json({
                error: true,
                message: "Choose the finance staff in Marriage Allowance settings before approving requests.",
            });
        }
        const updated = await transition(
            r._id,
            "pending_approval",
            { status: "pending_finance", approved_by: me.login, approved_by_name: me.name, approved_at: now },
            { at: now, by: me.login, by_name: me.name, role: "approver", action: "approved", note: d.note }
        );
        if (!updated) return raced(res);
        notifyUserId(r.user_id, payload("Marriage allowance approved", `${r.reference_number} was approved and sent to Finance.`, MY_URL));
        notifyLogins(
            settings.finance_users,
            payload("Marriage allowance for Finance", `${updated.employee_name} (${r.reference_number}): letter and certificate ready.`, INBOX_URL)
        );
        return res.json({ error: false, message: "Approved and sent to Finance.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/approval-decision", error);
    }
});

// Finance staff: approve (optionally with a payment reference). Finance does
// not return requests.
router.post("/:id/finance-decision", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, flags, request: r } = found;
        if (!flags.finance) return res.status(403).json({ error: true, message: "You are not finance staff for marriage allowances." });
        if (r.domain_user === me.login) return ownRefused(res);
        if (r.status !== "pending_finance") {
            return res.status(409).json({ error: true, message: "This request is no longer waiting for Finance." });
        }
        const note = str(req.body && req.body.note, 1000);
        const paymentReference = str(req.body && req.body.payment_reference, 100);
        const now = new Date();
        const updated = await transition(
            r._id,
            "pending_finance",
            {
                status: "completed",
                finance_by: me.login,
                finance_by_name: me.name,
                finance_at: now,
                finance_note: note,
                payment_reference: paymentReference,
            },
            { at: now, by: me.login, by_name: me.name, role: "finance", action: "finance_approved", note: [paymentReference && `Payment reference ${paymentReference}`, note].filter(Boolean).join(" — ") }
        );
        if (!updated) return raced(res);
        notifyUserId(r.user_id, payload("Marriage allowance approved by Finance", `${r.reference_number} is complete.`, MY_URL));
        return res.json({ error: false, message: "Approved by Finance.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/finance-decision", error);
    }
});

export default router;
