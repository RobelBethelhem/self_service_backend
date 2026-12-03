import mongoose from "mongoose";
const Schema = mongoose.Schema;

// Usage log for the help button (FAQ + Ask AI): who opened it, what they
// searched for and which questions they read. Read by FAQ Analytics
// (routes/rms/FaqAnalytics.js). Ask AI questions and answers are kept in
// AiConversation, not here.
//
// Each event carries the employee's department, position, grade and date of
// hire as HRIS had them that day, so the breakdowns stay true to the time.
export const FAQ_EVENTS = [
    "open", // the help panel was opened
    "search", // a search in the FAQ list; `query` + how many questions matched
    "item", // a question was expanded; `faq_id` + its text at the time
    "ai_mode", // switched to the Ask AI tab
];

const faqEventSchema = new Schema({
    domain_user: { type: String, required: true, trim: true, lowercase: true },
    user_id: { type: Schema.Types.ObjectId, ref: "User" },
    event: { type: String, enum: FAQ_EVENTS, required: true },

    query: { type: String, trim: true },
    results: { type: Number },
    faq_id: { type: Schema.Types.ObjectId, ref: "Faq" },
    question: { type: String, trim: true },
    topic: { type: String, trim: true },
    page: { type: String, trim: true },

    name: { type: String, trim: true },
    department: { type: String, trim: true },
    position: { type: String, trim: true },
    job_grade: { type: String, trim: true },
    employment_date: { type: String, trim: true }, // 'YYYY-MM-DD'

    at: { type: Date, default: Date.now },
});

faqEventSchema.index({ at: 1 });
faqEventSchema.index({ event: 1, at: -1 });
faqEventSchema.index({ domain_user: 1, event: 1, at: -1 });

const FaqEvent = mongoose.model("FaqEvent", faqEventSchema);
export default FaqEvent;
