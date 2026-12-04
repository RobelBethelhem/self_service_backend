import { Router } from "express";
import mongoose from "mongoose";
import multer from "multer";
import auth from "../../middleware/rms/auth.js";
import roleCheck from "../../middleware/rms/roleCheck.js";
import User from "../../models/rms/User.js";
import CashIndemnity, { CI_ACTIVE, CI_STATUSES } from "../../models/rms/CashIndemnity.js";
import CashIndemnityFile from "../../models/rms/CashIndemnityFile.js";
import CashIndemnitySettings from "../../models/rms/CashIndemnitySettings.js";
import CashIndemnityCounter from "../../models/rms/CashIndemnityCounter.js";
import PushNotificationService from "../../utils/rms/pushNotificationService.js";
import { getReportPool } from "../../utils/rms/hrisReportPool.js";
import { loadEmployeeIdentity, loadPositionHistory } from "../../utils/rms/employeeProfile.js";
import { getPaymentApprovers, savePaymentApprovers, SHARED_NOTE } from "../../utils/rms/paymentApprovers.js";
import {
    DEFAULT_SETTINGS,
    cashExitFor,
    cashKeySet,
    looksLikeCash,
    payableFor,
    positionKey,
    ruleLabel,
    sortRules,
    tidyPosition,
    todayEat,
} from "../../utils/rms/cashIndemnityRules.js";

// Cash indemnity — Payment Request. See models/rms/CashIndemnity.js for the
// statuses. Who may act:
//   Employee  files it once HRIS shows they moved from a cash position to a
//             non-cash one and a share is due (CashIndemnitySettings)
//   HR        any admin                                check / return  "Checked by"
//   Approver  PaymentApprovers.approvers (<=2)       approve / return "Approved by"
//   Finance   PaymentApprovers.finance_users          enters the accumulated
//             amount (core banking does not give it) and approves
// Approvers and finance staff are shared with the other payment requests
// (utils/rms/paymentApprovers.js). Nobody acts on their own request, and
// whoever checked a request cannot also approve it. Every transition is one
// conditional update on the current status.
//
// Independent module: removing this file, the four CashIndemnity* models,
// utils/rms/cashIndemnityRules.js and the mount in server.js restores the
// previous behaviour (the shared PaymentApprovers list stays).

const router = Router();

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const FILE_KINDS = {
    release_letter: "release letter",
    assignment_letter: "promotion / assignment letter",
};

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: 2, fields: 20 },
});

const withUpload = (req, res, next) =>
    upload.fields(Object.keys(FILE_KINDS).map((name) => ({ name, maxCount: 1 })))(req, res, (err) => {
        if (!err) return next();
        const message =
            err.code === "LIMIT_FILE_SIZE"
                ? "Each file must be 5 MB or smaller."
                : err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE"
                ? "Attach two files: the release letter and the promotion / assignment letter."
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
const round2 = (n) => Math.round(Number(n) * 100) / 100;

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
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const shareLabel = (p) => (p >= 100 ? "the full amount" : p === 50 ? "half" : `${p}%`);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const money = (n) =>
    `ETB ${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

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

const HRIS_DOWN = "HRIS could not be reached to confirm your details. Please try again in a moment.";

// The employee and their positions as HRIS has them today.
// -> { who, positions } or { status, message }
const hrisRecord = async (login, employeeId) => {
    try {
        const pool = await getReportPool();
        const who = await loadEmployeeIdentity(pool, login, employeeId);
        if (!who || !who.name) {
            return { status: 404, message: "Your record was not found in HRIS. Please contact the HR team." };
        }
        const positions = await loadPositionHistory(pool, login, employeeId);
        return { who, positions };
    } catch (e) {
        console.error("[cash-indemnity] HRIS lookup failed:", e.message);
        return { status: 503, message: HRIS_DOWN };
    }
};

const identityFields = (who) => ({
    employee_name: who.name,
    employee_id: who.employee_id,
    department: who.department,
    position: who.position,
    job_grade: who.job_grade,
    employment_date: who.employment_date,
});

const getSettings = async () => {
    const [s, shared] = await Promise.all([
        CashIndemnitySettings.findOne({ key: "default" }).lean(),
        getPaymentApprovers(),
    ]);
    const merged = { ...DEFAULT_SETTINGS, ...(s || {}) };
    if (!(merged.release_rules || []).length) merged.release_rules = DEFAULT_SETTINGS.release_rules;
    return { ...merged, approvers: shared.approvers, finance_users: shared.finance_users };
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
    console.error(`[cash-indemnity] ${where} error:`, error);
    return res.status(500).json({ error: true, message: "Internal Server Error" });
};

// ---------------------------------------------------------------------------
// Push notifications — best effort, never block or fail the request.
// ---------------------------------------------------------------------------

const MY_URL = "/payment-request/cash-indemnity";
const INBOX_URL = "/payment-request/cash-indemnity/inbox";

const payload = (title, body, url) => ({
    title,
    body,
    icon: "/zbss/favicon.ico",
    badge: "/zbss/favicon.ico",
    data: { type: "cash_indemnity", url, timestamp: new Date().toISOString() },
});

const notifyUserId = (userId, p) => {
    if (!userId) return;
    Promise.resolve(PushNotificationService.sendToUser(userId, p)).catch((e) =>
        console.error("[cash-indemnity] push failed:", e.message)
    );
};

const notifyLogins = (logins, p) => {
    usersByLogin(logins)
        .then((users) => users.forEach((u) => notifyUserId(u._id, p)))
        .catch((e) => console.error("[cash-indemnity] push lookup failed:", e.message));
};

const notifyHr = (p) => {
    Promise.resolve(PushNotificationService.sendToRole("admin", p)).catch((e) =>
        console.error("[cash-indemnity] push to HR failed:", e.message)
    );
};

// ---------------------------------------------------------------------------
// Where the employee stands
// ---------------------------------------------------------------------------

const activeOf = (login) =>
    CashIndemnity.findOne({ domain_user: login, status: { $in: CI_ACTIVE } })
        .select("-history")
        .lean();

// Completed requests for the same move out of cash.
const paidFor = (login, exitKey, exceptId) =>
    CashIndemnity.find({
        domain_user: login,
        exit_key: exitKey,
        status: "completed",
        ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    })
        .select("reference_number request_percent release_percent accumulated_amount payable_amount finance_at")
        .sort({ finance_at: 1 })
        .lean();

const rulesInfo = (settings) => ({
    release_rules: sortRules(settings.release_rules),
    require_direct_move: settings.require_direct_move !== false,
    configured: (settings.cash_positions || []).length > 0,
});

// cashExitFor plus what was already paid for the same move, and a sentence
// for the employee. `can_request` is the one thing that decides filing.
const standingFor = async (login, positions, settings, today) => {
    if (!(settings.cash_positions || []).length) {
        return {
            code: "not_configured",
            can_request: false,
            message: "Cash positions have not been set up in the portal yet. Please contact the HR team.",
            history: [],
        };
    }
    const s = cashExitFor(positions, settings, today);
    const current = s.current;
    const out = { ...s, can_request: false, paid_percent_before: 0, request_percent: 0, paid: [] };

    if (s.code === "no_history") {
        out.message = "HRIS lists no positions for you in the bank. Please contact the HR team.";
        return out;
    }
    if (s.code === "in_cash") {
        out.message = `Your current position, ${current.position}, is a cash position. Cash indemnity can be requested after you move to a non-cash position.`;
        return out;
    }
    if (s.code === "never_cash") {
        out.message = `HRIS shows no cash position before your current position (${current.position}), so there is no cash indemnity to request.`;
        return out;
    }
    const lastCash = s.exit.cash_positions[s.exit.cash_positions.length - 1].position;
    if (s.code === "not_direct") {
        const before = s.history[s.history.length - 2];
        out.message = `You left ${lastCash} on ${fmtDay(s.exit.new_position_from)}, but your position right before ${current.position} was ${before.position}, which is not a cash position. Cash indemnity is paid only when you move straight from a cash position to your current one. Please contact the HR team if this is wrong.`;
        return out;
    }

    const paid = await paidFor(login, s.exit.key);
    const paidBefore = Math.min(100, paid.reduce((sum, r) => sum + Number(r.request_percent || 0), 0));
    out.paid = paid;
    out.paid_percent_before = paidBefore;
    const moved = `You moved from ${lastCash} to ${s.exit.new_position} on ${fmtDay(s.exit.new_position_from)}`;

    if (s.code === "too_early") {
        const step = s.next_release || { percent: 100, after_months: 0 };
        out.message = `${moved}. ${cap(shareLabel(step.percent))} of your cash indemnity can be requested after ${plural(
            step.after_months,
            "month"
        )} in the new position, on ${fmtDay(s.eligible_on)} (${plural(s.days_left, "day")} from now).`;
        return out;
    }

    const due = s.release.percent;
    const request = Math.max(0, due - paidBefore);
    out.request_percent = request;
    if (request <= 0) {
        out.code = "nothing_due";
        out.message = s.next_release
            ? `${moved}. You have received ${shareLabel(paidBefore)} of your cash indemnity. The rest can be requested on ${fmtDay(
                  s.next_release.on
              )} (${plural(s.next_release.days_left, "day")} from now).`
            : `${moved}. You have received all of your cash indemnity for this move.`;
        return out;
    }
    out.can_request = true;
    out.message = paidBefore
        ? `${moved}. You have received ${paidBefore}% of your cash indemnity; you can now request the remaining ${request}%.`
        : `${moved} (${plural(s.months_in_new, "full month")} ago). You can request ${shareLabel(request)} of your accumulated cash indemnity.${
              s.next_release ? ` The rest can be requested on ${fmtDay(s.next_release.on)}.` : ""
          }`;
    return out;
};

// ---------------------------------------------------------------------------
// Employee
// ---------------------------------------------------------------------------

router.get("/me", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(404).json({ error: true, message: "Your portal account has no domain user." });
        const hris = await hrisRecord(me.login, me.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const { who, positions } = hris;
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
                    employment_date: who.employment_date,
                    terminated: who.terminated,
                    source: "HRIS",
                },
                standing: await standingFor(me.login, positions, settings, today),
                rules: rulesInfo(settings),
                active: await activeOf(me.login),
                today,
            },
        });
    } catch (error) {
        return fail(res, "GET /me", error);
    }
});

router.get("/mine", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.json({ error: false, data: [] });
        const rows = await CashIndemnity.find({ domain_user: me.login }).select("-history").sort({ filed_at: -1 }).lean();
        return res.json({ error: false, data: rows });
    } catch (error) {
        return fail(res, "GET /mine", error);
    }
});

// -> { files: { kind: {filename, mime, size, buffer} } } or { message }
const readFiles = (req, required) => {
    const files = {};
    for (const [kind, label] of Object.entries(FILE_KINDS)) {
        const f = req.files && req.files[kind] && req.files[kind][0];
        if (!f) {
            if (required) return { message: `Please attach the ${label} (PDF or a photo).` };
            continue;
        }
        const mime = fileMime(f.buffer);
        if (!mime) return { message: `"${str(f.originalname, 80)}" (${label}) is not a PDF, JPG, PNG or WEBP file.` };
        files[kind] = { filename: str(f.originalname, 200) || kind.replace("_", "-"), mime, size: f.size, buffer: f.buffer };
    }
    return { files };
};

const storeFiles = async (requestId, files, by) => {
    const out = {};
    for (const [kind, file] of Object.entries(files)) {
        const doc = await CashIndemnityFile.create({
            request_id: requestId,
            kind,
            filename: file.filename,
            mime: file.mime,
            size: file.size,
            data: file.buffer,
            uploaded_by: by,
        });
        out[kind] = { file_id: doc._id, filename: doc.filename, mime: doc.mime, size: doc.size, uploaded_at: doc.uploaded_at };
    }
    return out;
};

const dropFiles = (stored) =>
    CashIndemnityFile.deleteMany({ _id: { $in: Object.values(stored).map((a) => a.file_id) } }).catch(() => {});

// The move and the share, as recorded on a request.
const standingFields = (s) => ({
    exit_key: s.exit.key,
    cash_positions: s.exit.cash_positions,
    cash_from: s.exit.cash_from,
    cash_to: s.exit.cash_to,
    cash_months: s.exit.cash_months,
    new_position: s.exit.new_position,
    new_position_from: s.exit.new_position_from,
    months_in_new: s.months_in_new,
    position_history: s.history.map((h) => ({ position: h.position, from: h.from, to: h.to, cash: h.cash })),
    release_percent: s.release.percent,
    release_rule: ruleLabel(s.release),
    paid_percent_before: s.paid_percent_before,
    request_percent: s.request_percent,
});

router.post("/", auth, roleCheck(["user", "admin"]), withUpload, async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(404).json({ error: true, message: "Your portal account has no domain user." });

        const hris = await hrisRecord(me.login, me.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const { who, positions } = hris;
        if (who.terminated) return res.status(403).json({ error: true, message: "HRIS shows you have left the bank." });

        const active = await activeOf(me.login);
        if (active) {
            return res.status(409).json({
                error: true,
                message: `You already have a cash indemnity request in progress (${active.reference_number}).`,
            });
        }

        const settings = await getSettings();
        const standing = await standingFor(me.login, positions, settings, todayEat());
        if (!standing.can_request) {
            return res.status(409).json({ error: true, code: standing.code, message: standing.message });
        }

        const read = readFiles(req, true);
        if (!read.files) return res.status(400).json({ error: true, message: read.message });

        const now = new Date();
        const _id = new mongoose.Types.ObjectId();
        const stored = await storeFiles(_id, read.files, me.login);
        try {
            const doc = await CashIndemnity.create({
                _id,
                reference_number: await CashIndemnityCounter.getNextReference(),
                user_id: me.id,
                domain_user: me.login,
                ...identityFields(who),
                ...standingFields(standing),
                ...stored,
                employee_note: str(req.body && req.body.note, 1000),
                status: "pending_check",
                filed_at: now,
                submitted_at: now,
                updated_at: now,
                history: [{ at: now, by: me.login, by_name: me.name, role: "employee", action: "submitted" }],
            });
            notifyHr(
                payload(
                    "Cash indemnity to check",
                    `${doc.employee_name} (${doc.reference_number}) — ${shareLabel(doc.request_percent)}.`,
                    INBOX_URL
                )
            );
            return res.status(201).json({ error: false, message: `Sent to HR as ${doc.reference_number}.`, data: doc.toObject() });
        } catch (e) {
            await dropFiles(stored);
            throw e;
        }
    } catch (error) {
        return fail(res, "POST /", error);
    }
});

// Fix a returned request and send it again — back to HR. The share is worked
// out again from today's HRIS record (more months may have passed).
router.put("/:id", auth, roleCheck(["user", "admin"]), withUpload, async (req, res) => {
    try {
        const { id } = req.params;
        if (!isId(id)) return res.status(400).json({ error: true, message: "A valid request id is required" });
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });

        const current = await CashIndemnity.findById(id).lean();
        if (!current || current.domain_user !== me.login) {
            return res.status(404).json({ error: true, message: "Request not found" });
        }
        if (current.status !== "returned") {
            return res.status(409).json({ error: true, message: "Only a request returned to you can be changed." });
        }

        const hris = await hrisRecord(me.login, me.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const standing = await standingFor(me.login, hris.positions, await getSettings(), todayEat());
        if (!standing.can_request) {
            return res.status(409).json({ error: true, code: standing.code, message: standing.message });
        }
        if (standing.exit.key !== current.exit_key) {
            return res.status(409).json({
                error: true,
                message: "HRIS now shows a different move out of cash than this request. Please withdraw it and file a new one.",
            });
        }

        const read = readFiles(req, false);
        if (!read.files) return res.status(400).json({ error: true, message: read.message });
        const stored = await storeFiles(current._id, read.files, me.login);

        const now = new Date();
        const updated = await CashIndemnity.findOneAndUpdate(
            { _id: current._id, status: "returned" },
            {
                $set: {
                    ...identityFields(hris.who),
                    ...standingFields(standing),
                    ...stored,
                    ...(req.body && req.body.note !== undefined ? { employee_note: str(req.body.note, 1000) } : {}),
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
            await dropFiles(stored);
            return res.status(409).json({ error: true, message: "This request was just changed. Please reload." });
        }
        const replaced = Object.keys(stored)
            .map((kind) => current[kind] && current[kind].file_id)
            .filter(Boolean);
        if (replaced.length) await CashIndemnityFile.deleteMany({ _id: { $in: replaced } }).catch(() => {});
        notifyHr(payload("Cash indemnity sent again", `${updated.employee_name} (${updated.reference_number}).`, INBOX_URL));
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
        const updated = await CashIndemnity.findOneAndUpdate(
            { _id: id, domain_user: me.login, status: { $in: ["pending_check", "returned"] } },
            {
                $set: { status: "withdrawn", updated_at: now },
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
                message: "Only a request still with HR, or one returned to you, can be withdrawn.",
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
    try {
        const me = await whoAmI(req);
        const settings = await getSettings();
        const flags = me ? flagsFor(req, me, settings) : { hr: false, approver: false, finance: false };
        const count = (on, status) => (on ? CashIndemnity.countDocuments({ status }) : 0);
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
                positions_configured: (settings.cash_positions || []).length > 0,
            },
        });
    } catch (error) {
        return fail(res, "GET /context", error);
    }
});

// view: check | approval | finance; scope: pending (waiting, oldest first) | all
router.get("/queue", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });
        const flags = flagsFor(req, me, await getSettings());
        const view = str(req.query.view, 20);
        const pending = req.query.scope !== "all";

        let filter;
        if (view === "check" && flags.hr) {
            filter = pending ? { status: "pending_check" } : {};
            if (!pending && CI_STATUSES.includes(req.query.status)) filter.status = req.query.status;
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

        const rows = await CashIndemnity.find(filter)
            .select("-history -position_history")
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

const wholeNumber = (v, min, max) => {
    const n = Number(v);
    return v !== "" && v != null && Number.isInteger(n) && n >= min && n <= max ? n : null;
};

router.get("/admin/settings", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const s = await getSettings();
        const doc = await CashIndemnitySettings.findOne({ key: "default" }).select("updated_by updated_at").lean();
        const nameOf = await namesFor([...(s.approvers || []), ...(s.finance_users || [])]);
        return res.json({
            error: false,
            data: {
                cash_positions: s.cash_positions || [],
                release_rules: sortRules(s.release_rules),
                require_direct_move: s.require_direct_move !== false,
                approvers: (s.approvers || []).map((u) => ({ user: u, name: nameOf(u) })),
                finance_users: (s.finance_users || []).map((u) => ({ user: u, name: nameOf(u) })),
                shared_note: SHARED_NOTE,
                updated_by: (doc && doc.updated_by) || "",
                updated_at: (doc && doc.updated_at) || null,
            },
        });
    } catch (error) {
        return fail(res, "GET /admin/settings", error);
    }
});

router.put("/admin/settings", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const body = req.body || {};
        const bad = (message) => res.status(400).json({ error: true, message });

        const seen = new Set();
        const cash_positions = [];
        for (const p of parseList(body.cash_positions)) {
            const name = tidyPosition(p).slice(0, 150);
            const key = positionKey(name);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            cash_positions.push(name);
        }
        if (cash_positions.length > 300) return bad("Choose at most 300 cash positions.");

        const rules = parseList(body.release_rules);
        if (!rules.length) return bad("Add at least one release step.");
        if (rules.length > 6) return bad("Add at most six release steps.");
        const release_rules = [];
        for (const r of rules) {
            const after_months = wholeNumber(r && r.after_months, 0, 120);
            const percent = wholeNumber(r && r.percent, 1, 100);
            if (after_months == null) return bad("Every release step needs a number of months from 0 to 120.");
            if (percent == null) return bad("Every release step needs a percentage from 1 to 100.");
            release_rules.push({ after_months, percent });
        }
        const sorted = sortRules(release_rules);
        for (let i = 1; i < sorted.length; i += 1) {
            if (sorted[i].after_months === sorted[i - 1].after_months) return bad("Two release steps have the same number of months.");
            if (sorted[i].percent <= sorted[i - 1].percent) return bad("Each later release step must release a larger share.");
        }
        if (sorted[sorted.length - 1].percent !== 100) return bad("The last release step must release the full amount (100%).");

        const require_direct_move = body.require_direct_move === undefined ? true : String(body.require_direct_move) !== "false";

        const approvers = [...new Set(parseList(body.approvers).map(normalizeLogin).filter(Boolean))];
        if (approvers.length > 2) return bad("Choose at most two approvers.");
        const finance_users = [...new Set(parseList(body.finance_users).map(normalizeLogin).filter(Boolean))];
        if (finance_users.length > 20) return bad("Choose at most 20 finance staff.");

        const known = new Set((await usersByLogin([...approvers, ...finance_users])).map((u) => normalizeLogin(u.user)));
        const unknown = [...approvers, ...finance_users].filter((l) => !known.has(l));
        if (unknown.length) return bad(`Not a portal user: ${unknown.join(", ")}`);

        const me = await whoAmI(req);
        const by = me ? me.login : "";
        await savePaymentApprovers({ approvers, finance_users }, by);
        await CashIndemnitySettings.findOneAndUpdate(
            { key: "default" },
            { $set: { cash_positions, release_rules: sorted, require_direct_move, updated_by: by, updated_at: new Date() } },
            { upsert: true, new: true, runValidators: true }
        );
        return res.json({ error: false, message: "Settings saved." });
    } catch (error) {
        return fail(res, "PUT /admin/settings", error);
    }
});

// Every position name in HRIS once (spelling variants merged), for the cash
// position picker. `suggested`: the name looks like a cash position.
router.get("/admin/positions", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const settings = await getSettings();
        const chosen = cashKeySet(settings.cash_positions);
        let names = [];
        try {
            const pool = await getReportPool();
            const result = await pool
                .request()
                .query("SELECT Postion AS Name, COUNT(*) AS N FROM dbo.luPosition WHERE Postion IS NOT NULL GROUP BY Postion");
            names = result.recordset || [];
        } catch (e) {
            console.error("[cash-indemnity] position list from HRIS failed:", e.message);
            return res.status(503).json({ error: true, message: "HRIS could not be reached for the position list." });
        }
        const byKey = new Map();
        names.forEach((r) => {
            const name = tidyPosition(r.Name);
            const key = positionKey(name);
            if (!key) return;
            const seen = byKey.get(key);
            if (!seen || Number(r.N) > seen.n) byKey.set(key, { name, n: Number(r.N) || 0 });
        });
        const data = [...byKey.entries()]
            .map(([key, v]) => ({ name: v.name, cash: chosen.has(key), suggested: looksLikeCash(v.name) }))
            .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
        return res.json({ error: false, data });
    } catch (error) {
        return fail(res, "GET /admin/positions", error);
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
    const request = await CashIndemnity.findById(id).lean();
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
            approve: flags.approver && !own && request.status === "pending_approval" && request.checked_by !== me.login,
            return_approval: flags.approver && !own && request.status === "pending_approval",
            finance: flags.finance && !own && request.status === "pending_finance",
            checked_by_me: request.checked_by === me.login,
        };
        // Earlier payments for the same move, so Finance sees what went out.
        const paid = await paidFor(request.domain_user, request.exit_key, request._id);
        data.paid_before = paid;
        if (request.status !== "completed") {
            data.paid_amount_before = round2(paid.reduce((s, r) => s + Number(r.payable_amount || 0), 0));
        }
        const last = paid[paid.length - 1];
        data.last_accumulated = last ? last.accumulated_amount : null;
        if (!own) {
            data.previous = await CashIndemnity.find({
                domain_user: request.domain_user,
                _id: { $ne: request._id },
                status: { $in: ["completed", "pending_finance", "pending_approval", "pending_check"] },
            })
                .select("reference_number status request_percent payable_amount new_position submitted_at finance_at")
                .sort({ submitted_at: -1 })
                .lean();
        }
        return res.json({ error: false, data });
    } catch (error) {
        return fail(res, "GET /:id", error);
    }
});

router.get("/:id/file/:kind", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const { kind } = req.params;
        if (!FILE_KINDS[kind]) return res.status(404).json({ error: true, message: "File not found" });
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const att = found.request[kind];
        const file = att && att.file_id && (await CashIndemnityFile.findById(att.file_id).lean());
        if (!file) return res.status(404).json({ error: true, message: "File not found" });

        const safeName = (file.filename || kind.replace("_", "-")).replace(/[\r\n"]/g, "");
        res.set({
            "Content-Type": file.mime || "application/octet-stream",
            "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(safeName)}`,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        });
        return res.send(Buffer.from(file.data.buffer || file.data));
    } catch (error) {
        return fail(res, "GET /:id/file/:kind", error);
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
    CashIndemnity.findOneAndUpdate(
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
    notifyUserId(r.user_id, payload("Cash indemnity returned", `${r.reference_number}: ${note}`.slice(0, 180), MY_URL));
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
                message: "Choose the approvers in Cash Indemnity settings before checking requests.",
            });
        }
        // Today's HRIS identity for the approver and Finance. HRIS being down
        // does not hold the check up: the details from filing stay.
        let fresh = {};
        try {
            const who = await loadEmployeeIdentity(await getReportPool(), r.domain_user, r.employee_id);
            if (who && who.name) fresh = identityFields(who);
        } catch (e) {
            console.error("[cash-indemnity] HRIS refresh at check failed:", e.message);
        }
        const updated = await transition(
            r._id,
            "pending_check",
            { status: "pending_approval", checked_by: me.login, checked_by_name: me.name, checked_at: now, ...fresh },
            { at: now, by: me.login, by_name: me.name, role: "hr", action: "checked", note: d.note }
        );
        if (!updated) return raced(res);
        notifyUserId(r.user_id, payload("Cash indemnity checked by HR", `${r.reference_number} is now with the approver.`, MY_URL));
        notifyLogins(
            settings.approvers.filter((l) => l !== me.login),
            payload("Cash indemnity to approve", `${updated.employee_name} (${r.reference_number}).`, INBOX_URL)
        );
        return res.json({ error: false, message: "Checked and sent for approval.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/check-decision", error);
    }
});

// One of the approvers: approve -> to Finance ("Approved by").
router.post("/:id/approval-decision", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, flags, request: r, settings } = found;
        if (!flags.approver) return res.status(403).json({ error: true, message: "You are not an approver of cash indemnity." });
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
                message: "Choose the finance staff in Cash Indemnity settings before approving requests.",
            });
        }
        const updated = await transition(
            r._id,
            "pending_approval",
            { status: "pending_finance", approved_by: me.login, approved_by_name: me.name, approved_at: now },
            { at: now, by: me.login, by_name: me.name, role: "approver", action: "approved", note: d.note }
        );
        if (!updated) return raced(res);
        notifyUserId(r.user_id, payload("Cash indemnity approved", `${r.reference_number} was approved and sent to Finance.`, MY_URL));
        notifyLogins(
            settings.finance_users,
            payload("Cash indemnity for Finance", `${updated.employee_name} (${r.reference_number}): enter the accumulated amount.`, INBOX_URL)
        );
        return res.json({ error: false, message: "Approved and sent to Finance.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/approval-decision", error);
    }
});

// Finance staff enter the accumulated cash indemnity (core banking does not
// give it) and approve; the portal works out the amount to pay. Finance does
// not return requests.
router.post("/:id/finance-decision", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, flags, request: r } = found;
        if (!flags.finance) return res.status(403).json({ error: true, message: "You are not finance staff for cash indemnity." });
        if (r.domain_user === me.login) return ownRefused(res);
        if (r.status !== "pending_finance") {
            return res.status(409).json({ error: true, message: "This request is no longer waiting for Finance." });
        }
        const raw = str(req.body && req.body.accumulated_amount, 30).replace(/,/g, "");
        const accumulated = Number(raw);
        if (!raw || !Number.isFinite(accumulated) || accumulated <= 0 || accumulated > 100000000) {
            return res.status(400).json({ error: true, message: "Enter the accumulated cash indemnity amount (more than 0)." });
        }
        if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
            return res.status(400).json({ error: true, message: "The amount can have at most two decimals." });
        }
        const paid = await paidFor(r.domain_user, r.exit_key, r._id);
        const paidBefore = round2(paid.reduce((s, x) => s + Number(x.payable_amount || 0), 0));
        const payable = Math.max(0, round2(payableFor(accumulated, r.release_percent) - paidBefore));

        const note = str(req.body && req.body.note, 1000);
        const paymentReference = str(req.body && req.body.payment_reference, 100);
        const now = new Date();
        const updated = await transition(
            r._id,
            "pending_finance",
            {
                status: "completed",
                accumulated_amount: round2(accumulated),
                paid_amount_before: paidBefore,
                payable_amount: payable,
                finance_by: me.login,
                finance_by_name: me.name,
                finance_at: now,
                finance_note: note,
                payment_reference: paymentReference,
            },
            {
                at: now,
                by: me.login,
                by_name: me.name,
                role: "finance",
                action: "finance_approved",
                note: [
                    `Accumulated ${money(accumulated)}; ${r.release_percent}%${paidBefore ? ` less ${money(paidBefore)} paid before` : ""}: ${money(payable)} to pay`,
                    paymentReference && `Payment reference ${paymentReference}`,
                    note,
                ]
                    .filter(Boolean)
                    .join(" — "),
            }
        );
        if (!updated) return raced(res);
        notifyUserId(r.user_id, payload("Cash indemnity approved by Finance", `${r.reference_number}: ${money(payable)}.`, MY_URL));
        return res.json({ error: false, message: `Approved by Finance: ${money(payable)} to pay.`, data: updated });
    } catch (error) {
        return fail(res, "POST /:id/finance-decision", error);
    }
});

export default router;
