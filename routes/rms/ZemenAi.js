import { Router } from "express";
import { execFile } from "child_process";
import crypto from "crypto";
import dns from "dns";
import fs from "fs";
import http from "http";
import https from "https";
import net from "net";
import path from "path";
import tls from "tls";
import { fileURLToPath } from "url";
import auth from "../../middleware/rms/auth.js";
import roleCheck from "../../middleware/rms/roleCheck.js";
import { createAnswerCapture, recordAiTurn, sessionIdFrom } from "../../utils/rms/aiConversationLog.js";

// Ask AI — relays an employee's question to Zemen AI (the bank's internal
// policy assistant) and streams its answer back as server-sent events.
//
// The browser cannot call Zemen AI itself: that server only allows its own
// origin (Access-Control-Allow-Origin: https://zemenai.zemenbank.com), so the
// portal backend relays. Each question and its answer is kept for FAQ
// Analytics (models/rms/AiConversation.js); employees are told so in the panel.
//
// Environment (all optional, in the backend .env):
//   ZEMEN_AI_URL            default https://zemenai.zemenbank.com/api/chat
//   ZEMEN_AI_ADDRESS        IP to connect to (e.g. 10.1.1.143) when this server's
//                           DNS does not know the name; the certificate is still
//                           checked against the name in ZEMEN_AI_URL
//   ZEMEN_AI_CA_FILE        one more certificate file to trust (PEM or DER); the
//                           usual place is the certs folder, which needs no setting
//   ZEMEN_AI_TLS_INSECURE   "true" skips the certificate check — last resort only
//
// Certificates: Node does not read the Windows certificate store by default,
// so a certificate issued by the bank's own CA — or one whose server leaves
// out the intermediate, which browsers quietly fill in — fails here while it
// works in a browser. The relay therefore trusts Node's built-in list, this
// server's Windows store (natively on Node 22.15+, through PowerShell before),
// and every certificate in the backend's certs folder — the place for the
// bank's own Active Directory CA. When Zemen AI sends its
// certificate without the intermediate CA that issued it ("unable to verify
// the first certificate"), the relay downloads that intermediate from the
// address written in the certificate, exactly as browsers do — see
// completeChain below.
//
// Who failed: every 502 says where the failure came from —
//   source "portal-server"  this server could not reach Zemen AI (DNS,
//                           connection, certificate); Zemen AI never answered
//   source "zemen-ai"       Zemen AI answered with an error; its HTTP status
//                           and body are passed back verbatim (first 1000 chars)
// GET /diagnose (admins) runs DNS -> TCP -> TLS -> one real question step by
// step, shows which commit is running, and lists the last failures — no log
// files needed.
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
const RELAY = "zbss-ai-relay/4";

// ---------------------------------------------------------------------------
// Which code is running
// ---------------------------------------------------------------------------

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const STARTED_AT = new Date().toISOString();

// The commit checked out in the site folder, read from .git without running git.
const readCommit = () => {
    try {
        const gitDir = path.join(APP_ROOT, ".git");
        const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
        if (!head.startsWith("ref: ")) return { branch: "(detached)", commit: head.slice(0, 7) };
        const ref = head.slice(5);
        const branch = ref.replace(/^refs\/heads\//, "");
        const loose = path.join(gitDir, ref);
        if (fs.existsSync(loose)) return { branch, commit: fs.readFileSync(loose, "utf8").trim().slice(0, 7) };
        const packed = fs
            .readFileSync(path.join(gitDir, "packed-refs"), "utf8")
            .split(/\r?\n/)
            .find((line) => line.endsWith(` ${ref}`));
        return { branch, commit: packed ? packed.slice(0, 7) : "unknown" };
    } catch (e) {
        return { branch: "unknown", commit: "unknown" };
    }
};

// Read once at start-up: the commit this process is actually running.
const RUNNING = readCommit();

// ---------------------------------------------------------------------------
// Rate limit and the last failures
// ---------------------------------------------------------------------------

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

// The last failed questions, newest first, for GET /diagnose (in memory only).
const failures = [];
const remember = (entry) => {
    failures.unshift({ at: new Date().toISOString(), ...entry });
    failures.length = Math.min(failures.length, 25);
};

// Earlier assistant turns can carry the model's private <thought> notes; they
// were never part of the conversation the employee saw, so they are not sent back.
const stripThoughts = (s) => String(s).replace(/<thought>[\s\S]*?<\/thought>/gi, "").trim();

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const insecureMode = () => process.env.ZEMEN_AI_TLS_INSECURE === "true";

// Intermediate CA certificates downloaded by completeChain: { pem, fingerprint, name, url }.
const fetched = [];

const cnOf = (dn) => {
    const text = String(dn || "");
    const match = /(?:^|\n)CN=([^\n]+)/.exec(text);
    return match ? match[1] : text.split("\n")[0];
};

// --- The bank's own CA certificates, kept with the code ----------------------
//
// Zemen AI's certificate is issued by the bank's Active Directory CA
// ("zemenbank-MBDCP04-CA"). No public list contains it; bank PCs trust it
// because domain policy installs it in Windows — which is why Zemen AI opens
// fine in a browser there. Every .pem, .crt or .cer file in the backend's
// certs folder is trusted here (Base-64 or DER, the two formats Windows and
// browsers export), plus ZEMEN_AI_CA_FILE if set. Only certificates are read;
// never put a private key there.
const CERTS_DIR = path.join(APP_ROOT, "certs");

// Every certificate in a file, as PEM: one or many PEM blocks, or one DER.
const readCertFile = (file) => {
    const buf = fs.readFileSync(file);
    const blocks = buf.toString("latin1").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    return (blocks || [buf]).map((b) => new crypto.X509Certificate(b).toString());
};

// What was read, for GET /diagnose: [{ file, names, error }].
let localCAs = [];
const loadLocalCAs = () => {
    const files = [];
    try {
        for (const name of fs.readdirSync(CERTS_DIR).sort()) {
            if (/\.(pem|crt|cer)$/i.test(name)) files.push({ shown: `certs/${name}`, full: path.join(CERTS_DIR, name) });
        }
    } catch (e) {
        // no certs folder
    }
    const extra = process.env.ZEMEN_AI_CA_FILE;
    if (extra) files.push({ shown: extra, full: path.resolve(APP_ROOT, extra) });
    const pems = [];
    localCAs = files.map(({ shown, full }) => {
        try {
            const certs = readCertFile(full);
            pems.push(...certs);
            return { file: shown, names: certs.map((p) => cnOf(new crypto.X509Certificate(p).subject)) };
        } catch (e) {
            console.error(`[ai] certificate file ${shown} could not be read:`, e.message);
            return { file: shown, names: [], error: e.code === "ENOENT" ? "file not found" : e.message };
        }
    });
    return pems;
};

// --- This server's Windows certificate store --------------------------------
//
// Trusted Root and Intermediate CAs of the local machine — where domain policy
// puts the bank's CA on a domain-joined server. Node 22.15+ reads the store
// itself (getCACertificates("system")); on older Node the relay reads it once
// through PowerShell, the first time a certificate cannot be verified.
const POWERSHELL = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const STORE_SCRIPT =
    "$ErrorActionPreference = 'SilentlyContinue'; foreach ($s in 'Root', 'CA') { Get-ChildItem -Path ('Cert:\\LocalMachine\\' + $s) | ForEach-Object { [Convert]::ToBase64String($_.RawData) } }";

const namesOf = (pems) =>
    new Set(
        pems.map((p) => {
            try {
                return cnOf(new crypto.X509Certificate(p).subject);
            } catch (e) {
                return "";
            }
        })
    );

// { source: "node" | "powershell" | "none", count, names, pems (to add), error }
let windowsStore = null;
let windowsLoading = null;
const loadWindowsStore = () => {
    if (windowsStore) return Promise.resolve(windowsStore);
    if (windowsLoading) return windowsLoading;
    windowsLoading = new Promise((resolve) => {
        const done = (store) => {
            windowsStore = store;
            windowsLoading = null;
            if (store.pems.length) resetTls();
            resolve(store);
        };
        if (process.platform !== "win32") return done({ source: "none", count: 0, names: new Set(), pems: [] });
        if (typeof tls.getCACertificates === "function") {
            try {
                const pems = tls.getCACertificates("system");
                // Already part of trustedCAs(); kept only to answer "is it there?".
                return done({ source: "node", count: pems.length, names: namesOf(pems), pems: [] });
            } catch (e) {
                // fall through to PowerShell
            }
        }
        return execFile(
            POWERSHELL,
            ["-NoProfile", "-NonInteractive", "-Command", STORE_SCRIPT],
            { timeout: 30000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
            (err, stdout) => {
                if (err) {
                    console.error("[ai] could not read the Windows certificate store:", err.message);
                    return done({
                        source: "powershell",
                        count: 0,
                        names: new Set(),
                        pems: [],
                        error: err.killed ? "PowerShell took longer than 30 s" : err.message.split("\n")[0].slice(0, 160),
                    });
                }
                const pems = [];
                for (const line of String(stdout).split(/\r?\n/)) {
                    const b64 = line.trim();
                    if (!b64) continue;
                    try {
                        pems.push(new crypto.X509Certificate(Buffer.from(b64, "base64")).toString());
                    } catch (e) {
                        // not a certificate
                    }
                }
                return done({ source: "powershell", count: pems.length, names: namesOf(pems), pems });
            }
        );
    });
    return windowsLoading;
};

// Node's own list + the Windows store + the certs folder / ZEMEN_AI_CA_FILE
// + downloaded intermediates.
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
    if (windowsStore) list.push(...windowsStore.pems);
    list.push(...loadLocalCAs());
    list.push(...fetched.map((f) => f.pem));
    return Array.from(new Set(list));
};

// Built once, so the few hundred certificates are parsed once rather than on
// every question. null = Node's defaults (the list could not be built).
let context;
const trustedContext = () => {
    if (context !== undefined) return context;
    try {
        context = tls.createSecureContext({ ca: trustedCAs() });
    } catch (e) {
        console.error("[ai] could not build the certificate list; using Node's defaults:", e.message);
        context = null;
    }
    return context;
};

// No keep-alive: a stream can last minutes, and a socket nginx closed while
// idle would fail the next question.
let agent;
const httpsAgent = () => {
    if (agent) return agent;
    const opts = { keepAlive: false, rejectUnauthorized: !insecureMode() };
    if (!insecureMode() && trustedContext()) opts.secureContext = trustedContext();
    agent = new https.Agent(opts);
    return agent;
};

// Rebuild the certificate list and the agent on next use (a CA was added).
const resetTls = () => {
    context = undefined;
    if (agent) agent.destroy();
    agent = undefined;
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

const configuredAddress = () => {
    const address = String(process.env.ZEMEN_AI_ADDRESS || "").trim();
    return address && net.isIP(address) ? address : "";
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

const stageOf = (err) => {
    const code = (err && err.code) || "";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
    if (CERT_CODES.has(code) || /certificate/i.test((err && err.message) || "")) return "tls";
    if (NETWORK_CODES.has(code) || (err && err.message === "timed out")) return "connect";
    return "request";
};

// One sentence an admin can act on.
const explain = (err, url) => {
    const host = url.hostname;
    const port = url.port || (url.protocol === "http:" ? 80 : 443);
    const code = (err && err.code) || "";
    const message = (err && err.message) || "";
    const stage = stageOf(err);
    if (stage === "dns") {
        return `The portal server cannot find ${host} in DNS (${code}). Add it to the server's DNS or hosts file, or set ZEMEN_AI_ADDRESS to Zemen AI's IP address in the backend .env.`;
    }
    if (stage === "connect") {
        return `The portal server cannot connect to ${host} on port ${port} (${code || "timed out"}). A firewall between the portal server and Zemen AI is the usual cause.`;
    }
    if (stage === "tls") {
        // For a missing CA the certificate fix adds the exact next step.
        if (CHAIN_CODES.has(code)) return `The portal server does not trust Zemen AI's certificate (${code}).`;
        return `The portal server does not trust Zemen AI's certificate (${code || message}). Put the CA certificates of Zemen AI's certification path in the backend's certs folder; ZEMEN_AI_TLS_INSECURE=true is the last resort.`;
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

const timeoutError = (what, seconds) => Object.assign(new Error(`${what} within ${seconds} s`), { code: "ETIMEDOUT" });

// ---------------------------------------------------------------------------
// The missing intermediate certificate — what browsers fix silently
// ---------------------------------------------------------------------------
//
// "unable to verify the first certificate" (UNABLE_TO_VERIFY_LEAF_SIGNATURE)
// means Zemen AI's server sent its own certificate but not the intermediate
// CA certificate that signed it. A correctly configured server sends both
// (nginx: ssl_certificate pointing at the server certificate followed by the
// intermediate). Browsers hide the mistake: they download the missing
// intermediate from the address written inside the certificate (Authority
// Information Access, "CA Issuers") — which is why Zemen AI opens fine in
// Edge or Chrome. Node does not, so the relay does it here.
//
// Safe by construction: a downloaded certificate is kept only if it really
// signed the certificate below it, and an intermediate in the CA list is never
// trusted on its own (Node's allowPartialTrustChain is off) — the chain must
// still end at a root this server already trusts. A root is never trusted from
// a download.

const CHAIN_CODES = new Set([
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);
const CHAIN_RETRY_MS = 10 * 60000;

const isSelfSigned = (c) => c.checkIssued(c) && c.verify(c.publicKey);

const issuerUrls = (cert) =>
    String(cert.infoAccess || "")
        .split(/\r?\n/)
        .filter((line) => /^CA Issuers - URI:/i.test(line))
        .map((line) => line.replace(/^CA Issuers - URI:/i, "").trim())
        .filter((link) => /^https?:\/\//i.test(link));

const download = (link, redirects = 2) =>
    new Promise((resolve, reject) => {
        const lib = /^https:/i.test(link) ? https : http;
        const req = lib.get(
            link,
            { timeout: 8000, headers: { "User-Agent": "ZemenSelfService/1.0 (certificate fetch)" } },
            (res) => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
                    res.resume();
                    resolve(download(new URL(res.headers.location, link).toString(), redirects - 1));
                    return;
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    reject(new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                const parts = [];
                let size = 0;
                res.on("data", (chunk) => {
                    size += chunk.length;
                    if (size > 65536) req.destroy(new Error("too large to be a certificate"));
                    else parts.push(chunk);
                });
                res.on("end", () => resolve(Buffer.concat(parts)));
                res.on("error", reject);
            }
        );
        req.on("timeout", () => req.destroy(timeoutError("no answer", 8)));
        req.on("error", reject);
    });

// The certificate Zemen AI presents, without judging it.
const peerCertificate = (url) =>
    new Promise((resolve, reject) => {
        const opts = {
            host: configuredAddress() || url.hostname,
            port: Number(url.port) || 443,
            rejectUnauthorized: false,
        };
        if (!net.isIP(url.hostname)) opts.servername = url.hostname;
        const socket = tls.connect(opts, () => {
            const cert = socket.getPeerX509Certificate();
            socket.end();
            if (cert) resolve(cert);
            else reject(new Error("Zemen AI sent no certificate"));
        });
        socket.setTimeout(10000, () => socket.destroy(timeoutError("no TLS handshake", 10)));
        socket.once("error", reject);
    });

// Zemen AI's certificate, who issued it, and the missing intermediates above it.
const findIssuers = async (url) => {
    const leaf = await peerCertificate(url);
    return { ...(await walkIssuers(leaf)), issuer: cnOf(leaf.issuer) };
};

// Walks up from a certificate, downloading each missing intermediate. Notes
// say what happened; the next step is added by completeChain.
const walkIssuers = async (start) => {
    const found = [];
    let cert = start;
    for (let depth = 0; depth < 4; depth += 1) {
        if (isSelfSigned(cert)) return { found, root: cnOf(cert.subject), note: "" };
        const issuerName = cnOf(cert.issuer);
        const links = issuerUrls(cert);
        if (!links.length) {
            if (found.length) return { found, root: issuerName, note: "" };
            return {
                found,
                root: "",
                note: `Zemen AI sends its certificate without the CA certificate that issued it ("${issuerName}") and does not say where to download it.`,
            };
        }
        let issuer = null;
        let link = "";
        let why = "";
        for (const candidate of links) {
            try {
                const c = new crypto.X509Certificate(await download(candidate));
                if (!cert.checkIssued(c) || !cert.verify(c.publicKey)) {
                    throw new Error("the file there is not the certificate that signed it");
                }
                issuer = c;
                link = candidate;
                break;
            } catch (e) {
                why = `${candidate}: ${e.message}`;
            }
        }
        if (!issuer) {
            if (found.length) return { found, root: issuerName, note: "" };
            return {
                found,
                root: "",
                note: `Zemen AI sends its certificate without the CA certificate that issued it ("${issuerName}"), and downloading it failed (${why}).`,
            };
        }
        if (isSelfSigned(issuer)) {
            if (found.length) return { found, root: cnOf(issuer.subject), note: "" };
            return {
                found,
                root: cnOf(issuer.subject),
                note: `Zemen AI's certificate is issued directly by the root CA "${cnOf(issuer.subject)}", which this server does not trust.`,
            };
        }
        if (!issuer.ca) return { found, root: "", note: `${link} is not a CA certificate.` };
        found.push({ cert: issuer, url: link });
        cert = issuer;
    }
    return { found, root: "", note: "Zemen AI's certificate chain is longer than expected." };
};

// One download at a time; a failed attempt is not repeated for 10 minutes
// (force = the admin connection check). `ok` = something new was added, so
// asking again can succeed.
let chainFix = null;
let chainFixing = null;
const completeChain = (url, force = false) => {
    if (chainFixing) return chainFixing;
    if (!force && chainFix && Date.now() - chainFix.atMs < CHAIN_RETRY_MS) {
        return Promise.resolve({ ...chainFix, ok: false });
    }
    const hadStore = !!windowsStore;
    chainFixing = Promise.all([
        loadWindowsStore(),
        findIssuers(url).catch((e) => ({
            found: [],
            root: "",
            issuer: "",
            note: `Zemen AI's certificate could not be read (${e.code || e.message}).`,
        })),
    ])
        .then(([store, { found, root, issuer, note: seen }]) => {
            // The Windows store was read just now (old Node): asking again can succeed.
            const windowsNew = !hadStore && store.pems.length > 0;
            const inWindows = !!issuer && store.names.has(issuer);
            const inCertsFolder = !!issuer && localCAs.some((f) => f.names.includes(issuer));
            let note = seen;
            if (!found.length && issuer && !inWindows && !inCertsFolder) {
                note = [seen, windowsLine(store, issuer), caAction(issuer)].filter(Boolean).join(" ");
            }
            const known = new Set(fetched.map((f) => f.fingerprint));
            const fresh = found.filter((f) => !known.has(f.cert.fingerprint256));
            for (const f of fresh) {
                fetched.push({
                    pem: f.cert.toString(),
                    fingerprint: f.cert.fingerprint256,
                    name: cnOf(f.cert.subject),
                    url: f.url,
                });
            }
            if (fresh.length) resetTls();
            const added = found.map((f) => ({
                name: cnOf(f.cert.subject),
                issued_by: cnOf(f.cert.issuer),
                url: f.url,
                valid_to: f.cert.validTo,
            }));
            chainFix = {
                atMs: Date.now(),
                at: new Date().toISOString(),
                ok: fresh.length > 0 || windowsNew,
                issuer,
                in_windows_store: inWindows,
                in_certs_folder: inCertsFolder,
                windows_store: { source: store.source, count: store.count, error: store.error || "" },
                added,
                root,
                note,
            };
            if (windowsNew) console.warn(`[ai] read ${store.count} certificates from the Windows certificate store`);
            if (fresh.length) {
                console.warn(
                    `[ai] Zemen AI sends its certificate without its intermediate CA; downloaded ${fresh
                        .map((f) => `"${cnOf(f.cert.subject)}" from ${f.url}`)
                        .join(", ")}`
                );
            } else if (note) {
                console.error(`[ai] could not complete Zemen AI's certificate chain: ${note}`);
            }
            return chainFix;
        })
        .finally(() => {
            chainFixing = null;
        });
    return chainFixing;
};

// Whether this server's Windows certificate store has the CA, in one sentence.
const windowsLine = (store, name) => {
    if (!store || store.source === "none") return "";
    if (store.error) return `This server's Windows certificate store could not be read (${store.error}).`;
    return `It is not in this server's Windows certificate store either (${store.count} certificates checked); on bank PCs domain policy installs it, which is why browsers trust Zemen AI.`;
};

const caAction = (name) =>
    `Fix: export the "${name}" certificate from a browser on a bank PC (Base-64 or DER .cer) and save it in the backend's certs folder; every certificate there is trusted.`;

const publicFix = (fix) => {
    const { atMs, ...rest } = fix;
    return rest;
};

// What the certificate fix adds to an error message.
const chainNote = (fix, err) => {
    if (!fix) return "";
    if (fix.added.length && CERT_CODES.has(err.code)) {
        const names = fix.added.map((a) => `"${a.name}"`).join(", ");
        return `The missing intermediate CA certificate ${names} was downloaded automatically, but this server does not trust the root CA${fix.root ? ` "${fix.root}"` : ""} it leads to. ${caAction(fix.root || "root CA")}`;
    }
    return fix.added.length ? "" : fix.note;
};

const unavailable = (res, detail, source, upstream) =>
    res.status(502).json({
        error: true,
        message: "Zemen AI could not answer right now. Please try again shortly.",
        detail,
        source,
        upstream,
        relay: RELAY,
    });

const sendOptions = (payload, extra = {}) => ({
    method: "POST",
    headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Accept: "text/event-stream, application/json;q=0.9, */*;q=0.8",
        "User-Agent": "ZemenSelfService/1.0 (Ask AI relay)",
    },
    ...extra,
});

// ---------------------------------------------------------------------------
// POST /chat
// ---------------------------------------------------------------------------

router.post("/chat", auth, roleCheck(["user", "admin"]), (req, res) => {
    res.set("X-AI-Relay", RELAY);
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
        return unavailable(res, `ZEMEN_AI_URL is not a valid URL: ${AI_URL}`, "portal-server", {
            stage: "config",
        });
    }

    const payload = JSON.stringify({ query, history });
    const secure = url.protocol !== "http:";
    const lib = secure ? https : http;
    const address = configuredAddress();

    let current = null; // the request to Zemen AI in flight
    let clientGone = false;

    // The question and what Zemen AI answered, kept for FAQ Analytics
    // (utils/rms/aiConversationLog.js). Logged once, whatever the outcome.
    const startedAt = Date.now();
    const sessionId = sessionIdFrom(body.session_id, req.user._id);
    const capture = createAnswerCapture();
    let logged = false;
    const logTurn = (status, error) => {
        if (logged) return;
        logged = true;
        capture.finish();
        let outcome = status;
        let why = error || capture.error() || "";
        if (status === "answered" && (why || !capture.answer())) {
            outcome = "failed";
            why = why || "No answer came back.";
        }
        recordAiTurn({
            userId: req.user._id,
            sessionId,
            question: query,
            answer: capture.answer(),
            citations: capture.citations(),
            status: outcome,
            error: why || undefined,
            ms: Date.now() - startedAt,
        }).catch((e) => console.error("[ai] conversation not logged:", e.message));
    };

    // The employee closed the panel or pressed Stop: stop asking Zemen AI too.
    res.on("close", () => {
        if (res.writableEnded) return;
        clientGone = true;
        logTurn("stopped");
        if (current) current.destroy(new Error("client closed"));
    });

    // Zemen AI answered: stream a 200 through, pass any other answer back.
    const relay = (up) => {
        if (up.statusCode !== 200) {
            let text = "";
            up.setEncoding("utf8");
            up.on("data", (chunk) => {
                if (text.length < 4000) text += chunk;
            });
            up.on("end", () => {
                const said = briefBody(text);
                logTurn("failed", `Zemen AI answered HTTP ${up.statusCode}${said ? `: ${said}` : ""}`);
                const raw = {
                    status: up.statusCode,
                    content_type: up.headers["content-type"] || "",
                    server: up.headers.server || "",
                    body: text.slice(0, 1000),
                };
                console.error(`[ai] Zemen AI answered ${up.statusCode}: ${said}`);
                remember({ source: "zemen-ai", stage: "http", ...raw, body: said });
                if (res.headersSent) return;
                if (up.statusCode === 429) {
                    res.status(429).json({
                        error: true,
                        message: "Zemen AI is busy right now. Please wait a minute and try again.",
                        source: "zemen-ai",
                        upstream: raw,
                    });
                    return;
                }
                unavailable(res, `Zemen AI answered HTTP ${up.statusCode}${said ? `: ${said}` : ""}`, "zemen-ai", raw);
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
        up.on("data", (chunk) => {
            res.write(chunk);
            capture.push(chunk);
        });
        up.on("end", () => {
            res.end();
            logTurn("answered");
        });
        up.on("error", () => {
            res.end();
            logTurn("failed", "The answer was interrupted.");
        });
    };

    // Zemen AI could not be asked. `connected`: the connection (and TLS
    // handshake) was up, so a timeout is Zemen AI not answering, not the
    // network. `fix`: what the certificate fix found, if it ran.
    const fail = (err, connected, fix) => {
        const silent = connected && err.message === "timed out";
        const note = silent ? "" : chainNote(fix, err);
        const detail = silent
            ? `Zemen AI accepted the connection but sent no answer within ${TIMEOUT_MS / 1000} s.`
            : `${explain(err, url)}${note ? ` ${note}` : ""}`;
        const source = silent ? "zemen-ai" : "portal-server";
        logTurn("failed", detail);
        const raw = { stage: silent ? "response" : stageOf(err), code: err.code || "", message: err.message };
        if (fix) raw.chain_fix = publicFix(fix);
        console.error(`[ai] Zemen AI request failed (${err.code || "no code"}): ${err.message} — ${detail}`);
        remember({ source, ...raw, detail });
        if (!res.headersSent) {
            unavailable(res, detail, source, raw);
            return;
        }
        if (!res.writableEnded) {
            res.write(`event: error\ndata: ${JSON.stringify({ message: "The answer was interrupted." })}\n\n`);
            res.end();
        }
    };

    // attempt 1 = asked again after downloading a missing intermediate
    // certificate (fix = what was downloaded).
    const forward = (attempt, fix) => {
        const options = sendOptions(payload, { timeout: TIMEOUT_MS });
        if (secure) options.agent = httpsAgent();
        if (address) options.lookup = fixedLookup(address);
        let connected = false;

        const upstream = lib.request(url, options, relay);
        current = upstream;
        upstream.on("socket", (socket) => {
            socket.once(secure ? "secureConnect" : "connect", () => {
                connected = true;
            });
        });
        upstream.on("timeout", () => upstream.destroy(new Error("timed out")));
        upstream.on("error", (err) => {
            if (err.message === "client closed") return;
            if (attempt === 0 && secure && !insecureMode() && CHAIN_CODES.has(err.code)) {
                // Zemen AI left out its intermediate CA certificate: download
                // it the way a browser does, then ask once more.
                completeChain(url).then((found) => {
                    if (clientGone || res.headersSent) return;
                    if (found.ok) forward(1, found);
                    else fail(err, connected, found);
                });
                return;
            }
            fail(err, connected, fix);
        });
        upstream.end(payload);
    };

    forward(0, null);
});

// ---------------------------------------------------------------------------
// GET /diagnose — admins: where exactly does it fail?
// ---------------------------------------------------------------------------

const errorOf = (e) => ({ code: (e && e.code) || "", message: (e && e.message) || String(e) });

const certName = (o) => (o ? [o.CN, o.O].filter(Boolean).join(", ") : "");

const timed = async (step, fn) => {
    const started = Date.now();
    try {
        const out = await fn();
        return { step, ms: Date.now() - started, ...out };
    } catch (e) {
        return { step, ok: false, ms: Date.now() - started, error: errorOf(e) };
    }
};

const checkDns = async (host) => {
    const address = configuredAddress();
    if (address) return { ok: true, ips: [address], result: `not looked up: ZEMEN_AI_ADDRESS=${address}` };
    if (net.isIP(host)) return { ok: true, ips: [host], result: "the URL is an IP address" };
    const all = await dns.promises.lookup(host, { all: true });
    const ips = all.map((a) => a.address);
    return { ok: true, ips, result: ips.join(", ") };
};

const connectOnce = (ip, port) =>
    new Promise((resolve, reject) => {
        const socket = net.connect({ host: ip, port });
        socket.setTimeout(10000);
        socket.once("connect", () => {
            socket.destroy();
            resolve(ip);
        });
        socket.once("timeout", () => {
            socket.destroy();
            reject(timeoutError(`no answer from ${ip}:${port}`, 10));
        });
        socket.once("error", reject);
    });

// Every address the name has, in order, like the relay's own connection does.
const checkTcp = async (ips, port) => {
    const tried = [];
    for (const ip of ips) {
        try {
            await connectOnce(ip, port);
            return {
                ok: true,
                ip,
                result: `connected to ${ip}:${port}${tried.length ? ` (after ${tried.join("; ")})` : ""}`,
            };
        } catch (e) {
            tried.push(`${ip}: ${e.code || e.message}`);
            if (tried.length === ips.length) {
                const err = new Error(`could not connect on port ${port} — ${tried.join("; ")}`);
                err.code = e.code;
                throw err;
            }
        }
    }
    throw new Error("no address to connect to");
};

// Completes the handshake even with an untrusted certificate, so the report
// can show who issued it and why this server does not trust it.
const checkTls = (host, ip, port) =>
    new Promise((resolve, reject) => {
        const opts = { host: ip, port, rejectUnauthorized: false };
        if (!net.isIP(host)) opts.servername = host;
        if (trustedContext()) opts.secureContext = trustedContext();
        const socket = tls.connect(opts, () => {
            const cert = socket.getPeerCertificate(true) || {};
            const chain = [];
            const seen = new Set();
            for (let c = cert; c && c.subject && !seen.has(c.fingerprint256); c = c.issuerCertificate) {
                seen.add(c.fingerprint256);
                chain.push({ subject: certName(c.subject), issuer: certName(c.issuer), valid_to: c.valid_to });
            }
            const hostError = net.isIP(host) ? null : tls.checkServerIdentity(host, cert);
            const trusted = socket.authorized && !hostError;
            resolve({
                ok: trusted,
                trusted,
                result: trusted
                    ? "certificate trusted"
                    : `certificate NOT trusted: ${socket.authorizationError || (hostError && hostError.code) || "unknown"}`,
                authorization_error: socket.authorizationError
                    ? String(socket.authorizationError)
                    : hostError
                    ? hostError.code || hostError.message
                    : "",
                protocol: socket.getProtocol(),
                certificate: {
                    subject: certName(cert.subject),
                    issuer: certName(cert.issuer),
                    valid_from: cert.valid_from,
                    valid_to: cert.valid_to,
                    names: cert.subjectaltname || "",
                },
                chain,
            });
            socket.end();
        });
        socket.setTimeout(10000, () => {
            socket.destroy();
            reject(timeoutError("no TLS handshake", 10));
        });
        socket.once("error", reject);
    });

// One real question. If this server does not trust the certificate, the check
// is skipped for this one test only, so the report still shows what Zemen AI
// itself answers.
const checkHttp = (url, skipCertificateCheck) =>
    new Promise((resolve, reject) => {
        const payload = JSON.stringify({ query: "hello", history: [] });
        const secure = url.protocol !== "http:";
        const lib = secure ? https : http;
        const options = sendOptions(payload, { timeout: 15000 });
        if (secure) {
            options.agent = skipCertificateCheck
                ? new https.Agent({ keepAlive: false, rejectUnauthorized: false })
                : httpsAgent();
        }
        const address = configuredAddress();
        if (address) options.lookup = fixedLookup(address);

        let settled = false;
        const request = lib.request(url, options, (up) => {
            let body = "";
            up.setEncoding("utf8");
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                request.destroy();
                const type = String(up.headers["content-type"] || "");
                resolve({
                    ok: up.statusCode === 200 && /event-stream/.test(type),
                    result: `Zemen AI answered HTTP ${up.statusCode} (${type || "no content type"})`,
                    status: up.statusCode,
                    certificate_check_skipped: !!skipCertificateCheck,
                    headers: {
                        "content-type": type,
                        server: up.headers.server || "",
                        "access-control-allow-origin": up.headers["access-control-allow-origin"] || "",
                        "ratelimit-remaining": up.headers["ratelimit-remaining"] || "",
                    },
                    body: body.slice(0, 1500),
                });
            };
            // A streamed answer can run for a minute; the first seconds are enough.
            const timer = setTimeout(finish, 6000);
            up.on("data", (chunk) => {
                body += chunk;
                if (body.length >= 1500) finish();
            });
            up.on("end", finish);
            up.on("error", finish);
        });
        request.on("timeout", () => request.destroy(timeoutError("no answer", 15)));
        request.on("error", (e) => {
            if (!settled) {
                settled = true;
                reject(e);
            }
        });
        request.end(payload);
    });

const NGINX_FIX =
    "the Zemen AI team should make nginx send the full chain (ssl_certificate = the server certificate followed by the intermediate CA certificate), so every client works without this";

const verdictFor = ({ url, steps, http: httpStep, tlsStep, chainStep, ip, port, build }) => {
    const failed = steps.find((s) => s.ok === false && (s.step === "dns" || s.step === "tcp"));
    if (failed && failed.step === "dns") {
        return {
            source: "portal-server",
            summary: `The portal server cannot look up ${url.hostname} (${failed.error.code}). Zemen AI was never contacted. Fix DNS on the portal server, or set ZEMEN_AI_ADDRESS=<Zemen AI's IP, e.g. 10.1.1.143> in the backend .env.`,
        };
    }
    if (failed && failed.step === "tcp") {
        return {
            source: "network",
            summary: `The portal server cannot open a connection to ${url.hostname} (${ip}) on port ${port} (${failed.error.code || failed.error.message}). Zemen AI was never reached: a firewall or route between the portal server and Zemen AI blocks it. Ask the network team to allow port ${port} to ${ip} from the portal server.`,
        };
    }
    if (tlsStep && tlsStep.error) {
        return {
            source: "network",
            summary: `The connection opened, but the secure handshake with Zemen AI failed (${tlsStep.error.code || tlsStep.error.message}).`,
        };
    }
    // With ZEMEN_AI_TLS_INSECURE=true an untrusted certificate is not what fails.
    const untrusted = tlsStep && tlsStep.trusted === false && !insecureMode();
    if (httpStep && httpStep.error) {
        return {
            source: httpStep.error.code === "ETIMEDOUT" ? "zemen-ai" : "network",
            summary: `Zemen AI was reached but the question failed: ${httpStep.error.code || ""} ${httpStep.error.message}.`.trim(),
        };
    }
    if (httpStep && httpStep.status !== 200) {
        return {
            source: "zemen-ai",
            summary: `Zemen AI itself refused the question: it answered HTTP ${httpStep.status}${httpStep.body ? ` — "${briefBody(httpStep.body)}"` : ""}. The portal server reached it fine; this answer comes from the Zemen AI server.${untrusted ? " (Separately, this server does not trust its certificate either.)" : ""}`,
        };
    }
    const downloaded = chainStep && chainStep.added && chainStep.added.length ? chainStep.added : [];
    const names = downloaded.map((a) => `"${a.name}" (from ${a.url})`).join(", ");
    if (untrusted) {
        const why = tlsStep.authorization_error;
        const works = `Zemen AI itself works (it answered HTTP ${httpStep ? httpStep.status : "?"} when the certificate check was skipped)`;
        if (downloaded.length) {
            return {
                source: "portal-server",
                summary: `${works}. Its server leaves out the intermediate CA certificate; the portal downloaded ${names} automatically, the way browsers do, but Node on the portal server does not trust the root CA${chainStep.root ? ` "${chainStep.root}"` : ""} that it leads to (${why}). ${caAction(chainStep.root || "root CA")}`,
            };
        }
        if (chainStep && chainStep.note) {
            return {
                source: "portal-server",
                summary: `${works}, but the portal server cannot verify its certificate (${why}). ${chainStep.note}`,
            };
        }
        const issuer = tlsStep.certificate && tlsStep.certificate.issuer;
        return {
            source: "portal-server",
            summary: `${works}, but Node on the portal server does not trust its certificate: ${why}${issuer ? `, issued by "${issuer}"` : ""}. Every question fails at that check. Fix on the portal server: put the CA certificates of Zemen AI's certification path in the backend's certs folder, or as a last resort set ZEMEN_AI_TLS_INSECURE=true.`,
        };
    }
    if (downloaded.length) {
        return {
            source: "none",
            summary: `Working. Zemen AI's server sends its certificate without the intermediate CA certificate that issued it; the portal downloaded ${names} automatically, the way browsers do, and now trusts the full chain. For a lasting fix ${NGINX_FIX}.`,
        };
    }
    if (fetched.length) {
        return {
            source: "none",
            summary: `Working. The intermediate CA certificate ${fetched.map((f) => `"${f.name}"`).join(", ")} that Zemen AI's server leaves out was downloaded automatically, the way browsers do. For a lasting fix ${NGINX_FIX}.`,
        };
    }
    return {
        source: "none",
        summary: "Everything works from the portal server: Zemen AI answered HTTP 200 with a streamed answer. If employees still see errors, look at the recent failures below.",
    };
};

router.get("/diagnose", auth, roleCheck(["admin"]), async (req, res) => {
    res.set("X-AI-Relay", RELAY);
    const onDisk = readCommit();
    const build = {
        relay: RELAY,
        running_commit: RUNNING.commit,
        disk_commit: onDisk.commit,
        branch: onDisk.branch,
        restart_needed: RUNNING.commit !== onDisk.commit,
        started_at: STARTED_AT,
        node: process.version,
        windows_certificate_store: typeof tls.getCACertificates === "function",
    };
    // Read the Windows store first, so the certificate check below uses it.
    const store = await loadWindowsStore();
    trustedContext();
    const config = {
        url: AI_URL,
        address: configuredAddress() || "",
        ca_file: process.env.ZEMEN_AI_CA_FILE || "",
        tls_insecure: insecureMode(),
        certificate_files: localCAs,
        windows_store: { source: store.source, count: store.count, error: store.error || "" },
        downloaded_intermediates: fetched.map((f) => ({ name: f.name, url: f.url })),
    };

    let url;
    try {
        url = new URL(AI_URL);
    } catch (e) {
        return res.json({
            error: false,
            data: {
                build,
                config,
                steps: [],
                verdict: { source: "portal-server", summary: `ZEMEN_AI_URL is not a valid URL: ${AI_URL}` },
                recent_failures: failures,
            },
        });
    }
    const secure = url.protocol !== "http:";
    const port = Number(url.port) || (secure ? 443 : 80);

    const steps = [];
    const dnsStep = await timed("dns", () => checkDns(url.hostname));
    steps.push(dnsStep);
    let tlsStep = null;
    let chainStep = null;
    let httpStep = null;
    let tcpStep = null;
    if (dnsStep.ok) {
        tcpStep = await timed("tcp", () => checkTcp(dnsStep.ips, port));
        steps.push(tcpStep);
        if (tcpStep.ok) {
            if (secure) {
                tlsStep = await timed("tls", () => checkTls(url.hostname, tcpStep.ip, port));
                steps.push(tlsStep);
                // The intermediate is missing: download it as the relay would
                // (always a fresh attempt here), then check again.
                if (tlsStep.trusted === false && !insecureMode() && CHAIN_CODES.has(tlsStep.authorization_error)) {
                    chainStep = await timed("chain", async () => {
                        const fix = await completeChain(url, true);
                        return {
                            ok: fix.added.length > 0,
                            result: fix.added.length
                                ? `downloaded ${fix.added.map((a) => `"${a.name}" from ${a.url}`).join("; ")}`
                                : fix.note,
                            issuer: fix.issuer,
                            in_windows_store: fix.in_windows_store,
                            in_certs_folder: fix.in_certs_folder,
                            added: fix.added,
                            root: fix.root,
                            note: fix.note,
                        };
                    });
                    steps.push(chainStep);
                    if (chainStep.ok) {
                        tlsStep = await timed("tls_again", () => checkTls(url.hostname, tcpStep.ip, port));
                        steps.push(tlsStep);
                    }
                }
            }
            if (!tlsStep || !tlsStep.error) {
                const skip = secure && !insecureMode() && tlsStep && tlsStep.trusted === false;
                httpStep = await timed("http", () => checkHttp(url, skip));
                steps.push(httpStep);
            }
        }
    }

    const ip = (tcpStep && tcpStep.ip) || (dnsStep.ips || []).join(", ") || url.hostname;
    const verdict = verdictFor({ url, steps, http: httpStep, tlsStep, chainStep, ip, port, build });
    if (build.restart_needed) {
        verdict.restart = `The site folder has commit ${onDisk.commit} but this process is still running ${RUNNING.commit}. Restart the IIS site (or recycle its application pool) so the new code runs.`;
    }
    return res.json({ error: false, data: { build, config, steps, verdict, recent_failures: failures } });
});

export default router;
