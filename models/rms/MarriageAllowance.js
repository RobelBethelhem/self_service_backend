import mongoose from "mongoose";
const Schema = mongoose.Schema;

// Marriage allowance — the first Payment Request (routes/rms/MarriageAllowance.js).
//
//   scheduled         filed before the waiting period after hire is over; the
//                     portal sends it to HR by itself on `scheduled_for`
//   pending_check     HR checks it (any admin)                 -> "Checked by"
//   pending_approval  one of the (up to two) approvers         -> "Approved by"
//   pending_finance   Finance gets the letter + certificate and approves
//   completed         Finance approved
//   returned          sent back by HR or the approver; the employee fixes it
//                     and sends it again (back to HR)
//   withdrawn         the employee withdrew it, or cancelled the schedule
//   cancelled         a scheduled request the portal could not send (HRIS shows
//                     the employee has left the bank)
export const MA_STATUSES = [
    "scheduled",
    "pending_check",
    "pending_approval",
    "pending_finance",
    "completed",
    "returned",
    "withdrawn",
    "cancelled",
];

// At most one of these per employee at a time.
export const MA_ACTIVE = ["scheduled", "pending_check", "pending_approval", "pending_finance", "returned"];

const historySchema = new Schema(
    {
        at: { type: Date, default: Date.now },
        by: { type: String, trim: true },
        by_name: { type: String, trim: true },
        role: { type: String, enum: ["employee", "hr", "approver", "finance", "system"] },
        action: {
            type: String,
            enum: [
                "scheduled",
                "submitted",
                "auto_submitted",
                "resubmitted",
                "checked",
                "approved",
                "returned",
                "finance_approved",
                "withdrawn",
                "cancelled",
            ],
        },
        note: { type: String, trim: true },
    },
    { _id: false }
);

const attachmentSchema = new Schema({
    file_id: { type: Schema.Types.ObjectId, ref: "MarriageAllowanceFile" },
    filename: { type: String, trim: true },
    mime: { type: String, trim: true },
    size: { type: Number },
    uploaded_at: { type: Date, default: Date.now },
});

const marriageAllowanceSchema = new Schema({
    // Given when the request actually reaches HR (a scheduled one has none yet).
    reference_number: { type: String, trim: true },
    request_type: { type: String, default: "MarriageAllowance" },

    user_id: { type: Schema.Types.ObjectId, ref: "User", required: true },
    domain_user: { type: String, required: true, trim: true, lowercase: true, index: true },

    // The employee as HRIS had them; refreshed when HR checks the request.
    employee_name: { type: String, trim: true },
    employee_id: { type: String, trim: true },
    department: { type: String, trim: true },
    position: { type: String, trim: true },
    job_grade: { type: String, trim: true },
    gender: { type: String, trim: true },
    employment_date: { type: String, trim: true }, // 'YYYY-MM-DD'

    // The waiting period that applied when the employee filed.
    required_days: { type: Number },
    eligibility_rule: { type: String, trim: true },
    eligible_on: { type: String, trim: true }, // 'YYYY-MM-DD'

    spouse_first_name: { type: String, required: true, trim: true },
    spouse_middle_name: { type: String, required: true, trim: true },
    spouse_last_name: { type: String, required: true, trim: true },
    marriage_date: { type: String, required: true, trim: true }, // 'YYYY-MM-DD'
    registration_date: { type: String, required: true, trim: true }, // 'YYYY-MM-DD'
    marriage_window_months: { type: Number },
    certificate: attachmentSchema,

    status: { type: String, enum: MA_STATUSES, default: "pending_check", index: true },
    scheduled_for: { type: String, trim: true }, // 'YYYY-MM-DD', status "scheduled" only

    filed_at: { type: Date, default: Date.now }, // when the employee filled in the form
    submitted_at: { type: Date }, // when it reached HR

    checked_by: { type: String, trim: true },
    checked_by_name: { type: String, trim: true },
    checked_at: { type: Date },
    approved_by: { type: String, trim: true },
    approved_by_name: { type: String, trim: true },
    approved_at: { type: Date }, // also the date on the letter to Finance
    finance_by: { type: String, trim: true },
    finance_by_name: { type: String, trim: true },
    finance_at: { type: Date },
    finance_note: { type: String, trim: true },
    payment_reference: { type: String, trim: true },

    last_return: {
        role: { type: String },
        by: { type: String },
        by_name: { type: String },
        reason: { type: String },
        at: { type: Date },
    },

    history: [historySchema],
    updated_at: { type: Date, default: Date.now },
});

marriageAllowanceSchema.index({ status: 1, scheduled_for: 1 });
marriageAllowanceSchema.index({ status: 1, submitted_at: 1 });

const MarriageAllowance = mongoose.model("MarriageAllowance", marriageAllowanceSchema);
export default MarriageAllowance;
