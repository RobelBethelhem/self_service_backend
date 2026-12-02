import mongoose from "mongoose";
const Schema = mongoose.Schema;

// Medical reimbursement (cash-back) claim: the employee was diagnosed or bought
// medicine outside the bank's medical providers, paid cash, and asks to be
// refunded — 100% for themselves, 90% for a spouse or child (rates live in
// MedicalClaimSettings and are copied onto each claim when it is submitted).
//
// Flow:  pending_hr --HR approves--> pending_director --director approves-->
//        pending_finance --finance pays--> paid
//        HR or the director can return it instead (rejected_hr /
//        rejected_director); the employee amends and resubmits, which starts
//        again at HR. Finance cannot reject. The employee can withdraw a claim
//        that is still with HR or has been returned.

export const CLAIM_STATUSES = [
    "pending_hr",
    "rejected_hr",
    "pending_director",
    "rejected_director",
    "pending_finance",
    "paid",
    "withdrawn",
];

export const BENEFICIARIES = ["self", "spouse", "child"];

// What the employee paid for. Each one can make a document mandatory.
export const CLAIM_SERVICES = ["consultation", "medicine", "laboratory", "ultrasound", "other"];

export const ATTACHMENT_KINDS = [
    "receipt", // always required
    "medical_certificate", // always required
    "prescription", // required when medicine was bought
    "lab_request", // required for a laboratory test
    "ultrasound_request", // required for an ultrasound
    "other",
];

export const requiredAttachmentKinds = (services = []) => [
    "receipt",
    "medical_certificate",
    ...(services.includes("medicine") ? ["prescription"] : []),
    ...(services.includes("laboratory") ? ["lab_request"] : []),
    ...(services.includes("ultrasound") ? ["ultrasound_request"] : []),
];

const attachmentSchema = new Schema({
    file_id: { type: Schema.Types.ObjectId, ref: "MedicalClaimFile", required: true },
    kind: { type: String, enum: ATTACHMENT_KINDS, required: true },
    filename: { type: String, trim: true },
    mime: { type: String, trim: true },
    size: { type: Number },
    uploaded_at: { type: Date, default: Date.now },
});

const historySchema = new Schema(
    {
        at: { type: Date, default: Date.now },
        by: { type: String, trim: true }, // domain user
        by_name: { type: String, trim: true },
        role: { type: String, enum: ["employee", "hr", "director", "finance"] },
        action: {
            type: String,
            enum: ["submitted", "resubmitted", "approved", "rejected", "paid", "withdrawn"],
        },
        note: { type: String, trim: true },
    },
    { _id: false }
);

const medicalClaimSchema = new Schema({
    reference_number: { type: String, trim: true, index: true },

    // Who is claiming (snapshot from the portal account at submission).
    domain_user: { type: String, required: true, trim: true, lowercase: true, index: true },
    user_id: { type: Schema.Types.ObjectId, ref: "User" },
    employee_name: { type: String, trim: true },
    employee_id: { type: String, trim: true },
    department: { type: String, trim: true },

    // Who was treated.
    beneficiary: { type: String, enum: BENEFICIARIES, required: true },
    beneficiary_name: { type: String, trim: true },
    coverage_pct: { type: Number, required: true },

    // What was paid for.
    service_date: { type: String, trim: true }, // YYYY-MM-DD, no timezone to shift it
    facility_name: { type: String, trim: true },
    services: [{ type: String, enum: CLAIM_SERVICES }],
    description: { type: String, trim: true },
    amount_claimed: { type: Number, required: true },
    amount_reimbursable: { type: Number, required: true },

    attachments: [attachmentSchema],

    status: { type: String, enum: CLAIM_STATUSES, default: "pending_hr", index: true },
    director_user: { type: String, trim: true, lowercase: true }, // who decided at the director step
    last_rejection: {
        by: { type: String, trim: true },
        by_name: { type: String, trim: true },
        role: { type: String, trim: true },
        reason: { type: String, trim: true },
        at: { type: Date },
    },

    paid_amount: { type: Number },
    payment_reference: { type: String, trim: true },
    paid_by: { type: String, trim: true },
    paid_by_name: { type: String, trim: true },
    paid_at: { type: Date },

    history: [historySchema],
    submitted_at: { type: Date, default: Date.now },
    updated_at: { type: Date, default: Date.now },
});

medicalClaimSchema.index({ status: 1, submitted_at: -1 });

const MedicalClaim = mongoose.model("MedicalClaim", medicalClaimSchema);
export default MedicalClaim;
