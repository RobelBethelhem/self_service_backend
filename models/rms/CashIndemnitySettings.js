import mongoose from "mongoose";
const Schema = mongoose.Schema;

// Cash indemnity rules. Approvers and finance staff are shared with the other
// payment requests (models/rms/PaymentApprovers.js).
const releaseRuleSchema = new Schema(
    {
        after_months: { type: Number, min: 0, max: 120 }, // full months in the new position
        percent: { type: Number, min: 1, max: 100 }, // share due by then, in all
    },
    { _id: false }
);

const cashIndemnitySettingsSchema = new Schema({
    key: { type: String, default: "default", unique: true },
    // HRIS position names that are cash positions (spacing as HRIS has it;
    // matched ignoring case and spacing).
    cash_positions: [{ type: String, trim: true }],
    release_rules: [releaseRuleSchema],
    // true: only when the position right before the current one is a cash
    // position. false: also after further non-cash moves.
    require_direct_move: { type: Boolean, default: true },
    updated_by: { type: String, trim: true },
    updated_at: { type: Date },
});

const CashIndemnitySettings = mongoose.model("CashIndemnitySettings", cashIndemnitySettingsSchema);
export default CashIndemnitySettings;
