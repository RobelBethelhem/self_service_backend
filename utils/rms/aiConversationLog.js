// Ask AI conversation log — what employees asked Zemen AI and what it
// answered, for FAQ Analytics. Used by the relay in routes/rms/ZemenAi.js:
//
//   const capture = createAnswerCapture();
//   up.on("data", (chunk) => { res.write(chunk); capture.push(chunk); });
//   ...
//   recordAiTurn({ userId, sessionId, question, capture, status, error, ms });
//
// Logging is best effort: it never delays or breaks the answer stream.
import { StringDecoder } from "string_decoder";
import AiConversation, { MAX_TURNS_KEPT } from "../../models/rms/AiConversation.js";
import { snapshotFields, viewerFor } from "./viewerSnapshot.js";

const MAX_ANSWER_CHARS = 20000;
const MAX_QUESTION_CHARS = 4000;

const stripThoughts = (s) => String(s || "").replace(/<thought>[\s\S]*?<\/thought>/gi, "").trim();

const citationLabel = (c) => {
    if (!c) return null;
    if (typeof c === "string") return c;
    const base = c.title || c.name || c.source || c.document || c.file || null;
    return base ? String(base).slice(0, 200) : null;
};

// One server-sent-event block -> { event, data } (data JSON-parsed when it
// can be). Same rules as the browser's parser in src/api/zemenAi.js.
const parseBlock = (block) => {
    let event = "message";
    const data = [];
    block.split("\n").forEach((line) => {
        if (!line || line.startsWith(":")) return;
        const at = line.indexOf(":");
        const field = at < 0 ? line : line.slice(0, at);
        let value = at < 0 ? "" : line.slice(at + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
    });
    if (!data.length) return null;
    const raw = data.join("\n");
    try {
        return { event, data: JSON.parse(raw) };
    } catch (e) {
        return { event, data: raw };
    }
};

// Reads the answer out of Zemen AI's event stream as it passes through.
export const createAnswerCapture = () => {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let text = "";
    let citations = [];
    let error = "";

    const handle = (parsed) => {
        if (!parsed) return;
        const { event, data } = parsed;
        if (event === "token" && typeof data === "string") {
            if (text.length < MAX_ANSWER_CHARS) text += data;
        } else if (event === "citations" && Array.isArray(data)) {
            citations = data.map(citationLabel).filter(Boolean).slice(0, 8);
        } else if (event === "error") {
            error = String((data && data.message) || data || "error").slice(0, 300);
        }
    };

    const drain = () => {
        let cut = buffer.indexOf("\n\n");
        while (cut >= 0) {
            handle(parseBlock(buffer.slice(0, cut)));
            buffer = buffer.slice(cut + 2);
            cut = buffer.indexOf("\n\n");
        }
        // A runaway block without a blank line must not grow forever.
        if (buffer.length > 200000) buffer = buffer.slice(-100000);
    };

    return {
        push(chunk) {
            try {
                buffer += (typeof chunk === "string" ? chunk : decoder.write(chunk)).replace(/\r\n/g, "\n");
                drain();
            } catch (e) {
                /* never let logging break the stream */
            }
        },
        finish() {
            try {
                buffer += decoder.end().replace(/\r\n/g, "\n");
                drain();
                if (buffer.trim()) handle(parseBlock(buffer));
                buffer = "";
            } catch (e) {
                /* ignore */
            }
        },
        answer: () => stripThoughts(text).slice(0, MAX_ANSWER_CHARS),
        citations: () => citations,
        error: () => error,
    };
};

// Accepts the chat id the browser sends (letters, digits, - and _). Older
// browsers that send none get one conversation per employee per day.
export const sessionIdFrom = (value, userId) => {
    const v = String(value == null ? "" : value).trim();
    if (/^[A-Za-z0-9_-]{8,64}$/.test(v)) return v;
    const day = new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
    return `day-${userId}-${day}`;
};

// Adds one question and its answer to the conversation (creating it on the
// first question). status: answered | failed | stopped.
export const recordAiTurn = async ({ userId, sessionId, question, answer, citations, status, error, ms }) => {
    const viewer = await viewerFor(userId);
    if (!viewer) return;
    const now = new Date();
    const turn = {
        at: now,
        question: String(question || "").slice(0, MAX_QUESTION_CHARS),
        answer: String(answer || "").slice(0, MAX_ANSWER_CHARS),
        status,
        error: error ? String(error).slice(0, 500) : undefined,
        citations: (citations || []).slice(0, 8),
        ms,
    };
    await AiConversation.updateOne(
        { session_id: sessionId, user_id: viewer.user_id },
        {
            $setOnInsert: { started_at: now },
            $set: {
                last_at: now,
                domain_user: viewer.domain_user,
                employee_id: viewer.employee_id,
                ...snapshotFields(viewer),
            },
            $inc: { turn_count: 1 },
            $push: { turns: { $each: [turn], $slice: -MAX_TURNS_KEPT } },
        },
        { upsert: true }
    );
};
