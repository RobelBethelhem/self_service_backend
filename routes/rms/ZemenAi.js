import { Router } from "express";
import fs from "fs";
import http from "http";
import https from "https";
import net from "net";
import tls from "tls";
import auth from "../../middleware/rms/auth.js";
import roleCheck from "../../middleware/rms/roleCheck.js";

// Ask AI — relays an employee's question to Zemen AI (the bank's internal
// policy assistant) and streams its answer back as server-sent events.
//
// The browser cannot call Zemen AI itself: that server only allows its own
// origin (Access-Control-Allow-Origin: https://zemenai.zemenbank.com), so the
// portal backend relays. Nothing is stored here.
//
// Environment (all optional, in the backend .env):
//   ZEMEN_AI_URL            default https://zemenai.zemenbank.com/api/chat
//   ZEMEN_AI_ADDRESS        IP to connect to (e.g. 10.1.1.143) when this server's
//                           DNS does not know the name; the certificate is still
//                           checked against the name in ZEMEN_AI_URL
//   ZEMEN_AI_CA_FILE        PEM file with extra CA certificates to trust
//   ZEMEN_AI_TLS_INSECURE   "true" skips the certificate check — last resort only
//
// Certificates: Node does not read the Windows certificate store by default,
// so a certificate issued by the bank's own CA — or one whose server leaves
// out the intermediate, which browsers quietly fill in — fails here while it
// works in a browser. The relay therefore trusts Node's built-in list plus the
// Windows store (Node 22.15+), plus ZEMEN_AI_CA_FILE.
//
// When Zemen AI cannot be reached, the 502 carries `detail` saying why
// (DNS, firewall, certificate, or Zemen AI's own answer); the chat shows it to
// admins and it is written to the iisnode log.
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

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

// Node's own list + the Windows store + ZEMEN_AI_CA_FILE.
const trustedCAs = () => {
    const list = [];
    try {
        if (typeof tls.getCACertificates === "function") {
            list.push(...tls.getCACertificates("default"));
            list.push(...tls.getCACertificates("system"));
        } else {
            list.push(...tls.rootCertificates);
        }
    } catch (e) {
        console.warn("[ai] could not read the system certificate store:", e.message);
        list.push(...tls.rootCertificates);
    }
    const file = process.env.ZEMEN_AI_CA_FILE;
    if (file) {
        try {
            list.push(fs.readFileSync(file, "utf8"));
        } catch (e) {
            console.error(`[ai] ZEMEN_AI_CA_FILE ${file} could not be read:`, e.message);
        }
    }
    return Array.from(new Set(list));
};

// Built on first use, so the few hundred certificates are parsed once rather
// than on every question. No keep-alive: a stream can last minutes, and a
// socket nginx closed while idle would fail the next question.
let agent;
const httpsAgent = () => {
    if (agent) return agent;
    const insecure = process.env.ZEMEN_AI_TLS_INSECURE === "true";
    const opts = { keepAlive: false, rejectUnauthorized: !insecure };
    if (!insecure) {
        try {
            opts.secureContext = tls.createSecureContext({ ca: trustedCAs() });
        } catch (e) {
            console.error("[ai] could not build the certificate list; using Node's defaults:", e.message);
        }
    }
    agent = new https.Agent(opts);
    return agent;
};

// Connect to a fixed address but keep the name for SNI, Host and the
// certificate check. Handles both lookup shapes Node uses (all / single).
const fixedLookup = (address) => {
    const family = net.isIP(address) || 4;
    return (hostname, options, callback) => {
        const cb = typeof options === "function" ? options : callback;
        if (options && options.all) return cb(null, [{ address, family }]);
        return cb(null, address, family);
    };
};

const CERT_CODES = new Set([
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "CERT_HAS_EXPIRED",
    "CERT_NOT_YET_VALID",
    "CERT_UNTRUSTED",
    "CERT_SIGNATURE_FAILURE",
    "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const NETWORK_CODES = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EPIPE"]);

// One sentence an admin can act on.
const explain = (err, url) => {
    const host = url.hostname;
    const port = url.port || (url.protocol === "http:" ? 80 : 443);
    const code = (err && err.code) || "";
    const message = (err && err.message) || "";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
        return `The portal server cannot find ${host} in DNS (${code}). Add it to the server's DNS or hosts file, or set ZEMEN_AI_ADDRESS to Zemen AI's IP address in the backend .env.`;
    }
    if (NETWORK_CODES.has(code) || message === "timed out") {
        return `The portal server cannot connect to ${host} on port ${port} (${code || "timed out"}). A firewall between the portal server and Zemen AI is the usual cause.`;
    }
    if (CERT_CODES.has(code) || /certificate/i.test(message)) {
        return `The portal server does not trust Zemen AI's certificate (${code || message}). Install the bank's root and intermediate CA certificates on the server, or put them in a PEM file and set ZEMEN_AI_CA_FILE; ZEMEN_AI_TLS_INSECURE=true is the last resort.`;
    }
    return `${code || "Error"}: ${message}`.slice(0, 240);
};

// An HTML error page (nginx) or JSON body, reduced to one short line.
const briefBody = (text) =>
    String(text || "")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);

const unavailable = (res, detail) =>
    res.status(502).json({
        error: true,
        message: "Zemen AI could not answer right now. Please try again shortly.",
        detail,
    });

// ---------------------------------------------------------------------------
// POST /chat
// ---------------------------------------------------------------------------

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
        return unavailable(res, `ZEMEN_AI_URL is not a valid URL: ${AI_URL}`);
    }

    const payload = JSON.stringify({ query, history });
    const secure = url.protocol !== "http:";
    const lib = secure ? https : http;
    const address = String(process.env.ZEMEN_AI_ADDRESS || "").trim();

    const options = {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            Accept: "text/event-stream, application/json;q=0.9, */*;q=0.8",
            "User-Agent": "ZemenSelfService/1.0 (Ask AI relay)",
        },
        timeout: TIMEOUT_MS,
    };
    if (secure) options.agent = httpsAgent();
    if (address && net.isIP(address)) options.lookup = fixedLookup(address);

    const upstream = lib.request(url, options, (up) => {
        if (up.statusCode !== 200) {
            let text = "";
            up.setEncoding("utf8");
            up.on("data", (chunk) => {
                if (text.length < 2000) text += chunk;
            });
            up.on("end", () => {
                const said = briefBody(text);
                console.error(`[ai] Zemen AI answered ${up.statusCode}: ${said}`);
                if (res.headersSent) return;
                if (up.statusCode === 429) {
                    return res
                        .status(429)
                        .json({ error: true, message: "Zemen AI is busy right now. Please wait a minute and try again." });
                }
                return unavailable(res, `Zemen AI answered HTTP ${up.statusCode}${said ? `: ${said}` : ""}`);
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
    });

    upstream.on("timeout", () => upstream.destroy(new Error("timed out")));
    upstream.on("error", (err) => {
        if (err.message === "client closed") return;
        const detail = explain(err, url);
        console.error(`[ai] Zemen AI request failed (${err.code || "no code"}): ${err.message} — ${detail}`);
        if (!res.headersSent) return unavailable(res, detail);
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
