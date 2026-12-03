import mongoose from "mongoose";
const Schema = mongoose.Schema;

// Marriage allowance settings — one document, key "default". Edited by admins
// under Payment Request -> Marriage Allowance -> Settings.
//
// Waiting period after the date of hire: every rule that matches the employee
// counts and the SHORTEST one applies; with no match, default_days.
//   grade_rules        job grade (HRIS luJobGrade) at or above / at or below /
//                      exactly a grade -> days
//   position_keywords  the HRIS position title contains one of these words
//                      (e.g. "Manager", "Section Head") -> position_days
const gradeRuleSchema = new Schema(
    {
        grade: { type: String, trim: true, required: true },
        op: { type: String, enum: ["at_or_above", "at_or_below", "exactly"], default: "at_or_above" },
        days: { type: Number, required: true, min: 0, max: 3650 },
    },
    { _id: false }
);

const marriageAllowanceSettingsSchema = new Schema({
    key: { type: String, default: "default", unique: true },
    window_months: { type: Number, default: 6, min: 1, max: 60 },
    default_days: { type: Number, default: 90, min: 0, max: 3650 },
    position_days: { type: Number, default: 60, min: 0, max: 3650 },
    position_keywords: { type: [String], default: ["Manager", "Section Head"] },
    grade_rules: { type: [gradeRuleSchema], default: [{ grade: "VIII", op: "at_or_above", days: 60 }] },
    // Up to two people; either one approves ("Approved by").
    approvers: { type: [String], default: [] },
    finance_users: { type: [String], default: [] },
    updated_by: { type: String, trim: true },
    updated_at: { type: Date },
});

const MarriageAllowanceSettings = mongoose.model("MarriageAllowanceSettings", marriageAllowanceSettingsSchema);
export default MarriageAllowanceSettings;
