import PaymentApprovers from "../../models/rms/PaymentApprovers.js";
import MarriageAllowanceSettings from "../../models/rms/MarriageAllowanceSettings.js";
import MedicalClaimSettings from "../../models/rms/MedicalClaimSettings.js";

// The approvers and finance staff shared by the payment requests (see
// models/rms/PaymentApprovers.js). Saving them in any module's settings saves
// them for all.

const clean = (list) => [...new Set((list || []).map((l) => String(l || "").trim().toLowerCase()).filter(Boolean))];

// First use: start from what the modules already have, so nobody has to enter
// the people again — Marriage Allowance's approvers, and the finance staff of
// Medical Reimbursement and Marriage Allowance together.
const seed = async () => {
    const [ma, mc] = await Promise.all([
        MarriageAllowanceSettings.findOne({ key: "default" }).lean(),
        MedicalClaimSettings.findOne({ key: "default" }).lean(),
    ]);
    return {
        approvers: clean(ma && ma.approvers).slice(0, 2),
        finance_users: clean([...((mc && mc.finance_users) || []), ...((ma && ma.finance_users) || [])]),
    };
};

export const getPaymentApprovers = async () => {
    let doc = await PaymentApprovers.findOne({ key: "default" }).lean();
    if (!doc) {
        const initial = await seed();
        try {
            doc = await PaymentApprovers.findOneAndUpdate(
                { key: "default" },
                { $setOnInsert: { key: "default", ...initial, updated_by: "system", updated_at: new Date() } },
                { upsert: true, new: true }
            ).lean();
        } catch (e) {
            // Two first reads at once: the other one created it.
            if (e && e.code === 11000) doc = await PaymentApprovers.findOne({ key: "default" }).lean();
            else throw e;
        }
    }
    return {
        approvers: clean(doc && doc.approvers),
        finance_users: clean(doc && doc.finance_users),
        updated_by: (doc && doc.updated_by) || "",
        updated_at: (doc && doc.updated_at) || null,
    };
};

// Saves only the lists given; the other one is left as it is.
export const savePaymentApprovers = async ({ approvers, finance_users }, by) => {
    await getPaymentApprovers();
    const set = { updated_by: by || "", updated_at: new Date() };
    if (approvers !== undefined) set.approvers = clean(approvers).slice(0, 2);
    if (finance_users !== undefined) set.finance_users = clean(finance_users);
    await PaymentApprovers.findOneAndUpdate({ key: "default" }, { $set: set }, { runValidators: true });
};

export const SHARED_NOTE = {
    approvers: "Shared by Marriage Allowance and Cash Indemnity.",
    finance_users: "Shared by Medical Reimbursement, Marriage Allowance and Cash Indemnity.",
};
