import { Router } from "express";
import mongoose from "mongoose";
import multer from "multer";
import auth from "../../middleware/rms/auth.js";
import roleCheck from "../../middleware/rms/roleCheck.js";
import User from "../../models/rms/User.js";
import MedicalClaim, {
    ATTACHMENT_KINDS,
    BENEFICIARIES,
    CLAIM_SERVICES,
    CLAIM_STATUSES,
    requiredAttachmentKinds,
} from "../../models/rms/MedicalClaim.js";
import MedicalClaimFile from "../../models/rms/MedicalClaimFile.js";
import MedicalClaimSettings from "../../models/rms/MedicalClaimSettings.js";
import MedicalClaimCounter from "../../models/rms/MedicalClaimCounter.js";
import PushNotificationService from "../../utils/rms/pushNotificationService.js";
import { getReportPool } from "../../utils/rms/hrisReportPool.js";
import { loadEmployeeIdentity } from "../../utils/rms/employeeProfile.js";
import { getPaymentApprovers, savePaymentApprovers } from "../../utils/rms/paymentApprovers.js";

// Medical reimbursement (cash-back) claims — see models/rms/MedicalClaim.js
// for the flow. Who may act:
//   HR        any admin                         approve / return   (pending_hr)
//   Director  MedicalClaimSettings.director_user approve / return  (pending_director)
//   Finance   PaymentApprovers.finance_users     mark paid only     (pending_finance)
//             (shared with Marriage Allowance and Cash Indemnity — utils/rms/paymentApprovers.js)
// Nobody acts on their own claim. Every transition is a single conditional
// update on the current status, so two people clicking at once cannot both act.
//
// Independent module: removing this file, the four MedicalClaim* models and
// the mount in server.js restores the previous behaviour 1:1.

const router = Router();

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES_PER_REQUEST = 8;
const MAX_ATTACHMENTS = 16;

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES_PER_REQUEST, fields: 40 },
});

// multer errors come back as a JSON 400 instead of a generic 500.
const withUploads = (req, res, next) =>
    upload.any()(req, res, (err) => {
        if (!err) return next();
        const message =
            err.code === "LIMIT_FILE_SIZE"
                ? "Each file must be 5 MB or smaller."
                : err.code === "LIMIT_FILE_COUNT"
                ? `Attach at most ${MAX_FILES_PER_REQUEST} files at a time.`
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
const money = (n) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// 'DOMAIN\Robel.Asfaw' / 'robel.asfaw@x' -> 'robel.asfaw'
const normalizeLogin = (value) => {
    let login = String(value == null ? "" : value).trim();
    if (login.includes("\\")) login = login.slice(login.indexOf("\\") + 1);
    if (login.includes("@")) login = login.slice(0, login.indexOf("@"));
    return login.slice(0, 250).toLowerCase();
};

// Addis Ababa calendar day (UTC+3, no daylight saving).
const todayEat = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);

const isoDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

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

const KIND_LABEL = {
    receipt: "receipt",
    medical_certificate: "medical certificate",
    prescription: "prescription",
    lab_request: "laboratory request form",
    ultrasound_request: "ultrasound request form",
    other: "document",
};

const listText = (items) =>
    items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

// The portal account: login, id and a display name for timeline entries.
// The employee's name, number and department on a claim come from HRIS
// (hrisIdentity below), never from here.
const whoAmI = async (req) => {
    const u = await User.findById(req.user._id).select("user first_name last_name employee_id").lean();
    const login = u ? normalizeLogin(u.user) : "";
    if (!login) return null;
    return {
        id: u._id,
        login,
        name: fullName(u) || login,
        employee_id: u.employee_id || "",
    };
};

// Name, employee number and department as HRIS has them today — the source
// of truth for employee data, as in the letter requests.
// -> { who } or { status, message } when HRIS has no record or is unreachable.
const hrisIdentity = async (login, employeeId) => {
    let who;
    try {
        who = await loadEmployeeIdentity(await getReportPool(), login, employeeId);
    } catch (e) {
        console.error("[medical-claim] HRIS lookup failed:", e.message);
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
});

const getSettings = async () => {
    const [s, shared] = await Promise.all([
        MedicalClaimSettings.findOne({ key: "default" }).lean(),
        getPaymentApprovers(),
    ]);
    return {
        director_user: "",
        coverage_self: 100,
        coverage_family: 90,
        ...(s || {}),
        finance_users: shared.finance_users,
    };
};

const flagsFor = (req, me, settings) => ({
    hr: (req.user.roles || []).includes("admin"),
    director: !!settings.director_user && settings.director_user === me.login,
    finance: (settings.finance_users || []).includes(me.login),
});

const canView = (claim, me, flags) =>
    claim.domain_user === me.login ||
    flags.hr ||
    claim.director_user === me.login ||
    claim.paid_by === me.login ||
    (flags.director && claim.status === "pending_director") ||
    (flags.finance && ["pending_finance", "paid"].includes(claim.status));

// Users by AD login, case-insensitively — User.user keeps whatever case
// signup used.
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

// ---------------------------------------------------------------------------
// Push notifications — best effort, never block or fail the request.
// ---------------------------------------------------------------------------

const payload = (title, body, url) => ({
    title,
    body,
    icon: "/zbss/favicon.ico",
    badge: "/zbss/favicon.ico",
    data: { type: "medical_claim", url, timestamp: new Date().toISOString() },
});

const notifyUserId = (userId, p) => {
    if (!userId) return;
    Promise.resolve(PushNotificationService.sendToUser(userId, p)).catch((e) =>
        console.error("[medical-claim] push failed:", e.message)
    );
};

const notifyLogins = (logins, p) => {
    usersByLogin(logins)
        .then((users) => users.forEach((u) => notifyUserId(u._id, p)))
        .catch((e) => console.error("[medical-claim] push lookup failed:", e.message));
};

const notifyHr = (p) => {
    Promise.resolve(PushNotificationService.sendToRole("admin", p)).catch((e) =>
        console.error("[medical-claim] push to HR failed:", e.message)
    );
};

const MY_CLAIMS_URL = "/user/medical-claims";
const INBOX_URL = "/medical-claims/inbox";

// ---------------------------------------------------------------------------
// Reading what the employee sent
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

const parseAmount = (v) => {
    const n = Number(String(v == null ? "" : v).replace(/,/g, ""));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
};

const readClaimFields = (body, settings) => {
    const beneficiary = str(body.beneficiary, 20);
    if (!BENEFICIARIES.includes(beneficiary)) return { message: "Please choose who was treated." };

    const beneficiary_name = beneficiary === "self" ? "" : str(body.beneficiary_name, 150);
    if (beneficiary !== "self" && !beneficiary_name) {
        return { message: `Please write your ${beneficiary === "spouse" ? "spouse" : "child"}'s full name.` };
    }

    const service_date = str(body.service_date, 10);
    if (!isoDay(service_date)) return { message: "Please give the date of the treatment or purchase." };
    if (service_date > todayEat()) return { message: "The treatment date cannot be in the future." };

    const facility_name = str(body.facility_name, 200);
    if (!facility_name) return { message: "Please write where you were treated or bought the medicine." };

    const services = [...new Set(parseList(body.services).map((s) => String(s).trim()))].filter((s) =>
        CLAIM_SERVICES.includes(s)
    );
    if (!services.length) return { message: "Please tick what you paid for." };

    const amount = parseAmount(body.amount_claimed);
    if (!(amount > 0) || amount > 1000000) return { message: "Please enter the total amount on your receipts." };

    const coverage_pct = beneficiary === "self" ? settings.coverage_self : settings.coverage_family;
    return {
        fields: {
            beneficiary,
            beneficiary_name,
            service_date,
            facility_name,
            services,
            description: str(body.description, 1000),
            amount_claimed: amount,
            coverage_pct,
            amount_reimbursable: Math.round(amount * coverage_pct) / 100,
        },
    };
};

const readFiles = (files) => {
    const out = [];
    for (const f of files || []) {
        if (!ATTACHMENT_KINDS.includes(f.fieldname)) return { message: "An attachment has an unknown document type." };
        const mime = fileMime(f.buffer);
        if (!mime) return { message: `"${str(f.originalname, 80)}" is not a PDF, JPG, PNG or WEBP file.` };
        out.push({ kind: f.fieldname, filename: str(f.originalname, 200) || "document", mime, size: f.size, buffer: f.buffer });
    }
    return { files: out };
};

const missingMessage = (services, kinds) => {
    const missing = requiredAttachmentKinds(services).filter((k) => !kinds.includes(k));
    return missing.length ? `Please attach the ${listText(missing.map((k) => KIND_LABEL[k]))}.` : null;
};

const storeFiles = async (claimId, files, by) => {
    if (!files.length) return [];
    const docs = await MedicalClaimFile.insertMany(
        files.map((f) => ({
            claim_id: claimId,
            kind: f.kind,
            filename: f.filename,
            mime: f.mime,
            size: f.size,
            data: f.buffer,
            uploaded_by: by,
        }))
    );
    return docs.map((d) => ({
        _id: new mongoose.Types.ObjectId(),
        file_id: d._id,
        kind: d.kind,
        filename: d.filename,
        mime: d.mime,
        size: d.size,
        uploaded_at: d.uploaded_at,
    }));
};

const fail = (res, where, error) => {
    console.error(`[medical-claim] ${where} error:`, error);
    return res.status(500).json({ error: true, message: "Internal Server Error" });
};

// ---------------------------------------------------------------------------
// Employee
// ---------------------------------------------------------------------------

router.post("/", auth, roleCheck(["user", "admin"]), withUploads, async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(404).json({ error: true, message: "Your portal account has no domain user." });

        const settings = await getSettings();
        const { fields, message } = readClaimFields(req.body || {}, settings);
        if (!fields) return res.status(400).json({ error: true, message });

        const read = readFiles(req.files);
        if (!read.files) return res.status(400).json({ error: true, message: read.message });

        const missing = missingMessage(fields.services, read.files.map((f) => f.kind));
        if (missing) return res.status(400).json({ error: true, message: missing });

        const hris = await hrisIdentity(me.login, me.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const { who } = hris;

        const claimId = new mongoose.Types.ObjectId();
        const attachments = await storeFiles(claimId, read.files, me.login);
        let claim;
        try {
            const now = new Date();
            claim = await MedicalClaim.create({
                _id: claimId,
                reference_number: await MedicalClaimCounter.getNextReference(),
                domain_user: me.login,
                user_id: me.id,
                ...identityFields(who),
                ...fields,
                attachments,
                status: "pending_hr",
                history: [{ at: now, by: me.login, by_name: who.name, role: "employee", action: "submitted" }],
                submitted_at: now,
                updated_at: now,
            });
        } catch (e) {
            await MedicalClaimFile.deleteMany({ claim_id: claimId });
            throw e;
        }

        notifyHr(
            payload(
                "New medical reimbursement claim",
                `${who.name} claims ETB ${money(fields.amount_claimed)} (${claim.reference_number}).`,
                INBOX_URL
            )
        );
        return res.status(201).json({ error: false, message: "Your claim has been sent to HR.", data: claim.toObject() });
    } catch (error) {
        return fail(res, "POST /", error);
    }
});

// The caller's name, employee number and department from HRIS — shown on the
// claim form, and exactly what a claim submitted now would carry.
router.get("/me", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(404).json({ error: true, message: "Your portal account has no domain user." });
        const hris = await hrisIdentity(me.login, me.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const { who } = hris;
        return res.json({
            error: false,
            data: {
                name: who.name,
                employee_id: who.employee_id,
                department: who.department,
                position: who.position,
                source: "HRIS",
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
        const rows = await MedicalClaim.find({ domain_user: me.login }).sort({ submitted_at: -1 }).lean();
        return res.json({ error: false, data: rows });
    } catch (error) {
        return fail(res, "GET /mine", error);
    }
});

// Who the caller is in this flow, what is waiting for them, and the rates —
// drives the sidebar, the inbox tabs and the claim form.
router.get("/context", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const me = await whoAmI(req);
        const settings = await getSettings();
        const flags = me ? flagsFor(req, me, settings) : { hr: false, director: false, finance: false };
        const count = (on, status) => (on ? MedicalClaim.countDocuments({ status }) : 0);
        const [hr, director, finance] = await Promise.all([
            count(flags.hr, "pending_hr"),
            count(flags.director, "pending_director"),
            count(flags.finance, "pending_finance"),
        ]);
        return res.json({
            error: false,
            data: {
                flags,
                pending: { hr, director, finance },
                director_configured: !!settings.director_user,
                coverage: { self: settings.coverage_self, family: settings.coverage_family },
            },
        });
    } catch (error) {
        return fail(res, "GET /context", error);
    }
});

// The inbox for one role. pending = waiting for that role (oldest first);
// all = everything that role has seen.
router.get("/queue", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });
        const flags = flagsFor(req, me, await getSettings());
        const view = str(req.query.view, 20);
        const pending = req.query.scope !== "all";

        let filter;
        if (view === "hr" && flags.hr) {
            filter = pending ? { status: "pending_hr" } : {};
            if (!pending && CLAIM_STATUSES.includes(req.query.status)) filter.status = req.query.status;
        } else if (view === "director" && (flags.director || !pending)) {
            filter = pending
                ? { status: "pending_director" }
                : flags.director
                ? { $or: [{ status: "pending_director" }, { director_user: me.login }] }
                : { director_user: me.login };
        } else if (view === "finance" && (flags.finance || !pending)) {
            filter = pending
                ? { status: "pending_finance" }
                : flags.finance
                ? { status: { $in: ["pending_finance", "paid"] } }
                : { paid_by: me.login };
        } else {
            return res.status(403).json({ error: true, message: "You are not authorized" });
        }

        const rows = await MedicalClaim.find(filter)
            .select("-history")
            .sort({ submitted_at: pending ? 1 : -1 })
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

router.get("/admin/settings", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const s = await getSettings();
        const nameOf = await namesFor([s.director_user, ...(s.finance_users || [])]);
        return res.json({
            error: false,
            data: {
                director_user: s.director_user || "",
                director_name: s.director_user ? nameOf(s.director_user) : "",
                finance_users: (s.finance_users || []).map((u) => ({ user: u, name: nameOf(u) })),
                coverage_self: s.coverage_self,
                coverage_family: s.coverage_family,
                updated_by: s.updated_by || "",
                updated_at: s.updated_at || null,
            },
        });
    } catch (error) {
        return fail(res, "GET /admin/settings", error);
    }
});

router.put("/admin/settings", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const body = req.body || {};
        const director = normalizeLogin(body.director_user);
        const finance = [...new Set(parseList(body.finance_users).map(normalizeLogin).filter(Boolean))];
        if (finance.length > 20) return res.status(400).json({ error: true, message: "Choose at most 20 finance staff." });

        const pct = (v, dflt) => {
            if (v === undefined || v === null || v === "") return dflt;
            const n = Number(v);
            return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 100) / 100 : NaN;
        };
        const current = await getSettings();
        const coverage_self = pct(body.coverage_self, current.coverage_self);
        const coverage_family = pct(body.coverage_family, current.coverage_family);
        if (Number.isNaN(coverage_self) || Number.isNaN(coverage_family)) {
            return res.status(400).json({ error: true, message: "Coverage must be a percentage from 0 to 100." });
        }

        // Everyone named must be a portal user, or they could never sign in to act.
        const known = new Set((await usersByLogin([director, ...finance])).map((u) => normalizeLogin(u.user)));
        const unknown = [director, ...finance].filter((l) => l && !known.has(l));
        if (unknown.length) {
            return res.status(400).json({ error: true, message: `Not a portal user: ${unknown.join(", ")}` });
        }

        const me = await whoAmI(req);
        await savePaymentApprovers({ finance_users: finance }, me ? me.login : "");
        await MedicalClaimSettings.findOneAndUpdate(
            { key: "default" },
            {
                $set: {
                    director_user: director,
                    coverage_self,
                    coverage_family,
                    updated_by: me ? me.login : "",
                    updated_at: new Date(),
                },
            },
            { upsert: true, new: true }
        );
        return res.json({ error: false, message: "Settings saved." });
    } catch (error) {
        return fail(res, "PUT /admin/settings", error);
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
// One claim
// ---------------------------------------------------------------------------

const loadForViewer = async (req, res) => {
    const { id } = req.params;
    if (!isId(id)) {
        res.status(400).json({ error: true, message: "A valid claim id is required" });
        return null;
    }
    const me = await whoAmI(req);
    if (!me) {
        res.status(403).json({ error: true, message: "You are not authorized" });
        return null;
    }
    const flags = flagsFor(req, me, await getSettings());
    const claim = await MedicalClaim.findById(id).lean();
    if (!claim || !canView(claim, me, flags)) {
        res.status(404).json({ error: true, message: "Claim not found" });
        return null;
    }
    return { me, flags, claim };
};

router.get("/:id", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        return res.json({ error: false, data: found.claim });
    } catch (error) {
        return fail(res, "GET /:id", error);
    }
});

router.get("/:id/files/:attachmentId", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const att = (found.claim.attachments || []).find((a) => String(a._id) === String(req.params.attachmentId));
        const file = att && (await MedicalClaimFile.findById(att.file_id).lean());
        if (!file) return res.status(404).json({ error: true, message: "File not found" });

        const safeName = (file.filename || "document").replace(/[\r\n"]/g, "");
        res.set({
            "Content-Type": file.mime || "application/octet-stream",
            "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(safeName)}`,
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        });
        return res.send(Buffer.from(file.data.buffer || file.data));
    } catch (error) {
        return fail(res, "GET /:id/files", error);
    }
});

// Amend a returned claim and send it again — back to HR.
router.put("/:id", auth, roleCheck(["user", "admin"]), withUploads, async (req, res) => {
    try {
        const { id } = req.params;
        if (!isId(id)) return res.status(400).json({ error: true, message: "A valid claim id is required" });
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });

        const claim = await MedicalClaim.findById(id).lean();
        if (!claim || claim.domain_user !== me.login) return res.status(404).json({ error: true, message: "Claim not found" });
        if (!["rejected_hr", "rejected_director"].includes(claim.status)) {
            return res.status(409).json({ error: true, message: "Only a returned claim can be changed and sent again." });
        }

        const settings = await getSettings();
        const { fields, message } = readClaimFields(req.body || {}, settings);
        if (!fields) return res.status(400).json({ error: true, message });

        const read = readFiles(req.files);
        if (!read.files) return res.status(400).json({ error: true, message: read.message });

        const removeIds = parseList(req.body.remove_attachments).map(String);
        const kept = (claim.attachments || []).filter((a) => !removeIds.includes(String(a._id)));
        const removed = (claim.attachments || []).filter((a) => removeIds.includes(String(a._id)));
        if (kept.length + read.files.length > MAX_ATTACHMENTS) {
            return res.status(400).json({ error: true, message: `A claim can hold at most ${MAX_ATTACHMENTS} documents.` });
        }

        const missing = missingMessage(fields.services, [...kept.map((a) => a.kind), ...read.files.map((f) => f.kind)]);
        if (missing) return res.status(400).json({ error: true, message: missing });

        const hris = await hrisIdentity(me.login, me.employee_id || claim.employee_id);
        if (!hris.who) return res.status(hris.status).json({ error: true, message: hris.message });
        const { who } = hris;

        const added = await storeFiles(claim._id, read.files, me.login);
        const now = new Date();
        const updated = await MedicalClaim.findOneAndUpdate(
            { _id: claim._id, domain_user: me.login, status: claim.status },
            {
                $set: {
                    ...fields,
                    ...identityFields(who),
                    attachments: [...kept, ...added],
                    status: "pending_hr",
                    updated_at: now,
                },
                $push: {
                    history: {
                        at: now,
                        by: me.login,
                        by_name: who.name,
                        role: "employee",
                        action: "resubmitted",
                        note: str(req.body.note, 500),
                    },
                },
            },
            { new: true }
        ).lean();

        if (!updated) {
            await MedicalClaimFile.deleteMany({ _id: { $in: added.map((a) => a.file_id) } });
            return res.status(409).json({ error: true, message: "This claim changed meanwhile. Please reload it." });
        }
        if (removed.length) await MedicalClaimFile.deleteMany({ _id: { $in: removed.map((a) => a.file_id) } });

        notifyHr(
            payload(
                "Medical claim sent again",
                `${who.name} amended ${updated.reference_number} and sent it again.`,
                INBOX_URL
            )
        );
        return res.json({ error: false, message: "Your amended claim has been sent to HR.", data: updated });
    } catch (error) {
        return fail(res, "PUT /:id", error);
    }
});

router.post("/:id/withdraw", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const { id } = req.params;
        if (!isId(id)) return res.status(400).json({ error: true, message: "A valid claim id is required" });
        const me = await whoAmI(req);
        if (!me) return res.status(403).json({ error: true, message: "You are not authorized" });

        const now = new Date();
        const updated = await MedicalClaim.findOneAndUpdate(
            { _id: id, domain_user: me.login, status: { $in: ["pending_hr", "rejected_hr", "rejected_director"] } },
            {
                $set: { status: "withdrawn", updated_at: now },
                $push: {
                    history: { at: now, by: me.login, by_name: me.name, role: "employee", action: "withdrawn", note: str(req.body && req.body.note, 500) },
                },
            },
            { new: true }
        ).lean();
        if (!updated) {
            return res.status(409).json({
                error: true,
                message: "Only a claim that is still with HR, or has been returned to you, can be withdrawn.",
            });
        }
        return res.json({ error: false, message: "Claim withdrawn.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/withdraw", error);
    }
});

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

const ownClaimRefused = (res) =>
    res.status(403).json({ error: true, message: "You cannot act on your own claim. Someone else must handle it." });

const readDecision = (req, res) => {
    const decision = str(req.body && req.body.decision, 10);
    const note = str(req.body && req.body.note, 1000);
    if (!["approve", "reject"].includes(decision)) {
        res.status(400).json({ error: true, message: "Decision must be approve or reject" });
        return null;
    }
    if (decision === "reject" && note.length < 3) {
        res.status(400).json({ error: true, message: "Please write why the claim is being returned." });
        return null;
    }
    return { decision, note };
};

// Moves the claim on only if it is still at `from` — the single guard against
// two people acting at once.
const transition = (id, from, set, entry) =>
    MedicalClaim.findOneAndUpdate(
        { _id: id, status: from },
        { $set: { ...set, updated_at: entry.at }, $push: { history: entry } },
        { new: true }
    ).lean();

router.post("/:id/hr-decision", auth, roleCheck(["admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, claim } = found;
        if (claim.domain_user === me.login) return ownClaimRefused(res);
        if (claim.status !== "pending_hr") {
            return res.status(409).json({ error: true, message: "This claim is no longer waiting for HR." });
        }
        const d = readDecision(req, res);
        if (!d) return undefined;

        const now = new Date();
        const entry = { at: now, by: me.login, by_name: me.name, role: "hr", action: d.decision === "approve" ? "approved" : "rejected", note: d.note };

        if (d.decision === "approve") {
            const settings = await getSettings();
            if (!settings.director_user) {
                return res.status(409).json({
                    error: true,
                    message: "Choose the department director in Medical Reimbursement settings before approving claims.",
                });
            }
            // Re-read the employee from HRIS on approval, as the letters do, so
            // the director and Finance see today's record. HRIS being down does
            // not hold the approval up: the details from submission stay.
            const hris = await hrisIdentity(claim.domain_user, claim.employee_id);
            const fresh = hris.who ? identityFields(hris.who) : {};
            const updated = await transition(claim._id, "pending_hr", { status: "pending_director", ...fresh }, entry);
            if (!updated) return res.status(409).json({ error: true, message: "This claim was just handled by someone else." });
            notifyUserId(
                claim.user_id,
                payload("Medical claim approved by HR", `${claim.reference_number} is now with the director for approval.`, MY_CLAIMS_URL)
            );
            notifyLogins(
                [settings.director_user],
                payload(
                    "Medical claim awaiting your approval",
                    `${updated.employee_name}: ETB ${money(claim.amount_reimbursable)} (${claim.reference_number}).`,
                    INBOX_URL
                )
            );
            return res.json({ error: false, message: "Approved and sent to the director.", data: updated });
        }

        const updated = await transition(
            claim._id,
            "pending_hr",
            { status: "rejected_hr", last_rejection: { by: me.login, by_name: me.name, role: "hr", reason: d.note, at: now } },
            entry
        );
        if (!updated) return res.status(409).json({ error: true, message: "This claim was just handled by someone else." });
        notifyUserId(
            claim.user_id,
            payload("Medical claim returned by HR", `${claim.reference_number}: ${d.note}`.slice(0, 180), MY_CLAIMS_URL)
        );
        return res.json({ error: false, message: "Returned to the employee.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/hr-decision", error);
    }
});

router.post("/:id/director-decision", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, flags, claim } = found;
        if (!flags.director) return res.status(403).json({ error: true, message: "Only the assigned director can decide here." });
        if (claim.domain_user === me.login) return ownClaimRefused(res);
        if (claim.status !== "pending_director") {
            return res.status(409).json({ error: true, message: "This claim is no longer waiting for the director." });
        }
        const d = readDecision(req, res);
        if (!d) return undefined;

        const now = new Date();
        const entry = { at: now, by: me.login, by_name: me.name, role: "director", action: d.decision === "approve" ? "approved" : "rejected", note: d.note };

        if (d.decision === "approve") {
            const updated = await transition(claim._id, "pending_director", { status: "pending_finance", director_user: me.login }, entry);
            if (!updated) return res.status(409).json({ error: true, message: "This claim was just handled by someone else." });
            const settings = await getSettings();
            notifyUserId(
                claim.user_id,
                payload("Medical claim approved", `${claim.reference_number} is approved and waiting for payment by Finance.`, MY_CLAIMS_URL)
            );
            notifyLogins(
                settings.finance_users || [],
                payload(
                    "Medical claim ready for payment",
                    `${claim.employee_name}: ETB ${money(claim.amount_reimbursable)} (${claim.reference_number}).`,
                    INBOX_URL
                )
            );
            return res.json({ error: false, message: "Approved and sent to Finance.", data: updated });
        }

        const updated = await transition(
            claim._id,
            "pending_director",
            {
                status: "rejected_director",
                director_user: me.login,
                last_rejection: { by: me.login, by_name: me.name, role: "director", reason: d.note, at: now },
            },
            entry
        );
        if (!updated) return res.status(409).json({ error: true, message: "This claim was just handled by someone else." });
        notifyUserId(
            claim.user_id,
            payload("Medical claim returned by the director", `${claim.reference_number}: ${d.note}`.slice(0, 180), MY_CLAIMS_URL)
        );
        return res.json({ error: false, message: "Returned to the employee.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/director-decision", error);
    }
});

// Finance cannot return a claim — only record that it has been paid.
router.post("/:id/pay", auth, roleCheck(["user", "admin"]), async (req, res) => {
    try {
        const found = await loadForViewer(req, res);
        if (!found) return undefined;
        const { me, flags, claim } = found;
        if (!flags.finance) return res.status(403).json({ error: true, message: "Only the assigned finance staff can record payment." });
        if (claim.domain_user === me.login) return ownClaimRefused(res);
        if (claim.status !== "pending_finance") {
            return res.status(409).json({ error: true, message: "This claim is not waiting for payment." });
        }

        const body = req.body || {};
        const payment_reference = str(body.payment_reference, 100);
        if (!payment_reference) {
            return res.status(400).json({ error: true, message: "Please enter the payment or voucher reference." });
        }
        const paid_amount =
            body.paid_amount === undefined || body.paid_amount === null || body.paid_amount === ""
                ? claim.amount_reimbursable
                : parseAmount(body.paid_amount);
        if (!(paid_amount > 0) || paid_amount > claim.amount_claimed) {
            return res.status(400).json({ error: true, message: "The paid amount must be more than 0 and not more than the amount claimed." });
        }

        const now = new Date();
        const updated = await transition(
            claim._id,
            "pending_finance",
            { status: "paid", paid_amount, payment_reference, paid_by: me.login, paid_by_name: me.name, paid_at: now },
            { at: now, by: me.login, by_name: me.name, role: "finance", action: "paid", note: str(body.note, 500) }
        );
        if (!updated) return res.status(409).json({ error: true, message: "This claim was just handled by someone else." });
        notifyUserId(
            claim.user_id,
            payload("Medical claim paid", `ETB ${money(paid_amount)} for ${claim.reference_number} has been paid to you.`, MY_CLAIMS_URL)
        );
        return res.json({ error: false, message: "Recorded as paid.", data: updated });
    } catch (error) {
        return fail(res, "POST /:id/pay", error);
    }
});

export default router;
