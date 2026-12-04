import mongoose from "mongoose";
const Schema = mongoose.Schema;

// Cash indemnity — Payment Request (routes/rms/CashIndemnity.js). An employee
// who moved from a cash position to a non-cash one asks for the cash indemnity
// accumulated while in cash: part of it (e.g. half) after some months in the
// new position, the rest later (CashIndemnitySettings.release_rules).
//
//   pending_check     HR checks it (any admin)                 -> "Checked by"
//   pending_approval  one of the (up to two) shared approvers  -> "Approved by"
//   pending_finance   Finance enters the accumulated amount and approves
//   completed         Finance approved; `payable_amount` is what is paid
//   returned          sent back by HR or the approver; the employee fixes it
//                     and sends it again (back to HR)
//   withdrawn         the employee withdrew it
export const CI_STATUSES = [
    "pending_check",
    "pending_approval",
    "pending_finance",
    "completed",
    "returned",
    "withdrawn",
];

// At most one of these per employee at a time.
export const CI_ACTIVE = ["pending_check", "pending_approval", "pending_finance", "returned"];

const historySchema = new Schema(
    {
        at: { type: Date, default: Date.now },
        by: { type: String, trim: true },
        by_name: { type: String, trim: true },
        role: { type: String, enum: ["employee", "hr", "approver", "finance", "system"] },
        action: {
            type: String,
            enum: ["submitted", "resubmitted", "checked", "approved", "returned", "finance_approved", "withdrawn"],
        },
        note: { type: String, trim: true },
    },
    { _id: false }
);

const attachmentSchema = new Schema({
    file_id: { type: Schema.Types.ObjectId, ref: "CashIndemnityFile" },
    filename: { type: String, trim: true },
    mime: { type: String, trim: true },
    size: { type: Number },
    uploaded_at: { type: Date, default: Date.now },
});

const positionSchema = new Schema(
    {
        position: { type: String, trim: true },
        from: { type: String, trim: true }, // 'YYYY-MM-DD'
        to: { type: String, trim: true }, // 'YYYY-MM-DD'
        cash: { type: Boolean },
    },
    { _id: false }
);

const cashIndemnitySchema = new Schema({
    reference_number: { type: String, trim: true },
    request_type: { type: String, default: "CashIndemnity" },

    user_id: { type: Schema.Types.ObjectId, ref: "User", required: true },
    domain_user: { type: String, required: true, trim: true, lowercase: true, index: true },

    // The employee as HRIS had them; refreshed when HR checks the request.
    employee_name: { type: String, trim: true },
    employee_id: { type: String, trim: true },
    department: { type: String, trim: true },
    position: { type: String, trim: true }, // current position
    job_grade: { type: String, trim: true },
    employment_date: { type: String, trim: true },

    // The move out of cash, from the HRIS position history at filing.
    exit_key: { type: String, trim: true, index: true }, // day the new position started
    cash_positions: [positionSchema], // the cash positions held up to the move
    cash_from: { type: String, trim: true },
    cash_to: { type: String, trim: true },
    cash_months: { type: Number },
    new_position: { type: String, trim: true },
    new_position_from: { type: String, trim: true },
    months_in_new: { type: Number }, // full months in the new position when filed
    position_history: [positionSchema], // every position in the bank, as HRIS listed them

    // Share of the accumulated amount: `release_percent` is due by now in all;
    // `paid_percent_before` went out on earlier requests for the same move;
    // this request is for `request_percent` (= release - paid before).
    release_percent: { type: Number },
    release_rule: { type: String, trim: true },
    paid_percent_before: { type: Number, default: 0 },
    request_percent: { type: Number },

    release_letter: attachmentSchema,
    assignment_letter: attachmentSchema, // promotion / assignment letter
    employee_note: { type: String, trim: true },

    // Entered by Finance when approving (core banking does not give it):
    // payable = accumulated x release_percent% - paid on earlier requests
    // for the same move.
    accumulated_amount: { type: Number },
    paid_amount_before: { type: Number },
    payable_amount: { type: Number },

    status: { type: String, enum: CI_STATUSES, default: "pending_check", index: true },
    filed_at: { type: Date, default: Date.now },
    submitted_at: { type: Date },

    checked_by: { type: String, trim: true },
    checked_by_name: { type: String, trim: true },
    checked_at: { type: Date },
    approved_by: { type: String, trim: true },
    approved_by_name: { type: String, trim: true },
    approved_at: { type: Date },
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

cashIndemnitySchema.index({ status: 1, submitted_at: 1 });
cashIndemnitySchema.index({ domain_user: 1, exit_key: 1 });

const CashIndemnity = mongoose.model("CashIndemnity", cashIndemnitySchema);
export default CashIndemnity;
