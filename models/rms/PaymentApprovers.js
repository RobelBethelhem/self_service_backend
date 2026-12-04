import mongoose from "mongoose";
const Schema = mongoose.Schema;

// People shared by the payment requests, so admins enter them once:
//   finance_users  Medical Reimbursement, Marriage Allowance, Cash Indemnity
//   approvers      ("Approved by", at most two) Marriage Allowance, Cash Indemnity
// Medical Reimbursement keeps its own director (MedicalClaimSettings).
// The first read fills it from the lists already saved in those modules'
// settings (utils/rms/paymentApprovers.js).
const paymentApproversSchema = new Schema({
    key: { type: String, default: "default", unique: true },
    approvers: {
        type: [{ type: String, trim: true, lowercase: true }],
        default: [],
        validate: [(v) => v.length <= 2, "At most two approvers"],
    },
    finance_users: [{ type: String, trim: true, lowercase: true }],
    updated_by: { type: String, trim: true },
    updated_at: { type: Date },
});

const PaymentApprovers = mongoose.model("PaymentApprovers", paymentApproversSchema);
export default PaymentApprovers;
