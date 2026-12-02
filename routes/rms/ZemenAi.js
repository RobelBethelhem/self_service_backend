import { Router } from "express";
import http from "http";
import https from "https";
import auth from "../../middleware/rms/auth.js";
import roleCheck from "../../middleware/rms/roleCheck.js";

// Ask AI — relays an employee's question to Zemen AI (the bank's internal
// policy assistant) and streams its answer back as server-sent events.
//
// The browser cannot call Zemen AI itself: that server only allows its own
// origin (Access-Control-Allow-Origin: https://zemenai.zemenbank.com), so the
// portal backend relays. Nothing is stored here.
//
// Environment:
//   ZEMEN_AI_URL            default https://zemenai.zemenbank.com/api/chat
//   ZEMEN_AI_TLS_INSECURE   "true" skips the certificate check — only for an
//                           internal CA whose chain is not installed on this server
//
// For the answer to appear word by word under IIS, web.config's <iisnode>
// element needs flushResponse="true"; without it the whole answer still
// arrives, just at the end.

const router = Router();

const AI_URL = process.env.ZEMEN_AI_URL || "https://zemenai.zemenbank.com/api/chat";
const MAX_QUERY_CHARS = 2000;
const MAX_TURNS = 12;
const MAX_TURN_CHARS = 6000;
const TIMEOUT_MS = 120000;

// Zemen AI allows 120 requests a minute per caller, and every employee reaches
// it through this one server — so each employee gets a fair share.
const PER_USER_PER_MINUTE = 15;
const recent = new Map();

const allow = (key) => {
    const now = Date.now();
    const list = (recent.get(key) || []).filter((t) => now - t < 60000);
    const ok = list.length < PER_USER_PER_MINUTE;
    if (ok) list.push(now);
    recent.set(key, list);
    return ok;
};

// Earlier assistant turns can carry the model's private <thought> notes; they
// were never part of the conversation the employee saw, so they are not sent back.
const stripThoughts = (s) => String(s).replace(/<thought>[\s\S]*?<\/thought>/gi, "").trim();

const unavailable = (res) =>
    res.status(502).json({ error: true, message: "Zemen AI could not answer right now. Please try again shortly." });

router.post("/chat", auth, roleCheck(["user", "admin"]), (req, res) => {
    const body = req.body || {};
    const query = String(body.query || "").trim();
    if (!query) return res.status(400).json({ error: true, message: "Please type a question." });
    if (query.length > MAX_QUERY_CHARS) {
        return res.status(400).json({ error: true, message: `Please keep the question under ${MAX_QUERY_CHARS} characters.` });
    }

    const history = (Array.isArray(body.history) ? body.history : [])
        .slice(-MAX_TURNS)
        .filter((t) => t && (t.role === "user" || t.role === "assistant") && typeof t.content === "string")
        .map((t) => ({ role: t.role, content: stripThoughts(t.content).slice(0, MAX_TURN_CHARS) }))
        .filter((t) => t.content);

    if (!allow(String(req.user._id))) {
        return res
            .status(429)
            .json({ error: true, message: "You are asking very quickly. Please wait a minute and try again." });
    }

    let url;
    try {
        url = new URL(AI_URL);
    } catch (e) {
        console.error("[ai] ZEMEN_AI_URL is not a valid URL:", AI_URL);
        return unavailable(res);
    }

    const payload = JSON.stringify({ query, history });
    const lib = url.protocol === "http:" ? http : https;

    const upstream = lib.request(
        url,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
                Accept: "text/event-stream",
            },
            rejectUnauthorized: process.env.ZEMEN_AI_TLS_INSECURE !== "true",
            timeout: TIMEOUT_MS,
        },
        (up) => {
            if (up.statusCode !== 200) {
                let text = "";
                up.on("data", (chunk) => {
                    if (text.length < 500) text += chunk;
                });
                up.on("end", () => {
                    console.error(`[ai] Zemen AI answered ${up.statusCode}: ${text.slice(0, 300)}`);
                    if (!res.headersSent) unavailable(res);
                });
                return;
            }

            res.status(200);
            res.set({
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                "X-Accel-Buffering": "no",
            });
            res.flushHeaders();
            up.on("data", (chunk) => res.write(chunk));
            up.on("end", () => res.end());
            up.on("error", () => res.end());
        }
    );

    upstream.on("timeout", () => upstream.destroy(new Error("timed out")));
    upstream.on("error", (err) => {
        if (err.message !== "client closed") console.error("[ai] Zemen AI request failed:", err.message);
        if (!res.headersSent) return unavailable(res);
        if (!res.writableEnded) {
            res.write(`event: error\ndata: ${JSON.stringify({ message: "The answer was interrupted." })}\n\n`);
            res.end();
        }
    });

    // The employee closed the panel or pressed Stop: stop asking Zemen AI too.
    res.on("close", () => {
        if (!res.writableEnded) upstream.destroy(new Error("client closed"));
    });

    upstream.end(payload);
});

export default router;
