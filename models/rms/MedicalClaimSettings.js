import mongoose from "mongoose";
const Schema = mongoose.Schema;

// Who handles medical reimbursement claims after HR, set by an admin:
// the director of Performance Management and Employee Service (approves or
// returns), and the finance staff who pay approved claims (any of them may).
// One document, key "default".
const medicalClaimSettingsSchema = new Schema({
    key: { type: String, default: "default", unique: true },
    director_user: { type: String, trim: true, lowercase: true, default: "" },
    finance_users: [{ type: String, trim: true, lowercase: true }],
    // Share of the paid amount the bank refunds, in percent.
    coverage_self: { type: Number, default: 100 },
    coverage_family: { type: Number, default: 90 }, // spouse and children
    updated_by: { type: String, trim: true },
    updated_at: { type: Date },
});

const MedicalClaimSettings = mongoose.model("MedicalClaimSettings", medicalClaimSettingsSchema);
export default MedicalClaimSettings;
