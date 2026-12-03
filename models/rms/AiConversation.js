import mongoose from "mongoose";
const Schema = mongoose.Schema;

// One Ask AI conversation (a chat in the help panel, from opening it or
// pressing "New chat" until the next one): every question the employee asked
// and what Zemen AI answered. Written by the relay in routes/rms/ZemenAi.js,
// read by FAQ Analytics. Employees are told in the panel that questions are
// recorded.
export const MAX_TURNS_KEPT = 200;

const turnSchema = new Schema(
    {
        at: { type: Date, default: Date.now },
        question: { type: String, trim: true },
        answer: { type: String },
        status: { type: String, enum: ["answered", "failed", "stopped"], default: "answered" },
        error: { type: String, trim: true },
        citations: [{ type: String, trim: true }],
        ms: { type: Number }, // time until the answer finished
    },
    { _id: false }
);

const aiConversationSchema = new Schema({
    session_id: { type: String, required: true, trim: true },
    user_id: { type: Schema.Types.ObjectId, ref: "User", required: true },
    domain_user: { type: String, trim: true, lowercase: true },

    name: { type: String, trim: true },
    employee_id: { type: String, trim: true },
    department: { type: String, trim: true },
    position: { type: String, trim: true },
    job_grade: { type: String, trim: true },
    employment_date: { type: String, trim: true }, // 'YYYY-MM-DD'

    started_at: { type: Date, default: Date.now },
    last_at: { type: Date, default: Date.now },
    turn_count: { type: Number, default: 0 },
    turns: [turnSchema],
});

aiConversationSchema.index({ session_id: 1, user_id: 1 }, { unique: true });
aiConversationSchema.index({ last_at: -1 });
aiConversationSchema.index({ "turns.at": 1 });

const AiConversation = mongoose.model("AiConversation", aiConversationSchema);
export default AiConversation;
