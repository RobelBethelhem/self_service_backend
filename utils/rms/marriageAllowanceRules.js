// Marriage allowance eligibility — pure functions, no database or HRIS access
// (routes/rms/MarriageAllowance.js supplies the employee and the settings).
//
// Dates are 'YYYY-MM-DD' strings of the Addis Ababa calendar and are handled
// as whole UTC days, so no timezone can move them.

export const DEFAULT_SETTINGS = {
    window_months: 6,
    default_days: 90,
    position_days: 60,
    position_keywords: ["Manager", "Section Head"],
    grade_rules: [{ grade: "VIII", op: "at_or_above", days: 60 }],
    approvers: [],
    finance_users: [],
};

export const GRADE_OPS = ["at_or_above", "at_or_below", "exactly"];
export const OP_LABEL = { at_or_above: "at or above", at_or_below: "at or below", exactly: "exactly" };

// HRIS job grades (luJobGrade) in order — the fallback for the settings page
// when HRIS cannot be reached.
export const KNOWN_GRADES = [
    "I", "II", "III", "IV", "V", "V Level I", "V Level II", "V Level III", "VI", "VII", "VIII",
    "IX", "X", "XI", "XII", "XIII", "XIV", "XV", "XVI",
];

const DAY_MS = 24 * 3600 * 1000;

export const isoDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
export const dayNumber = (day) => Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
export const dayString = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
export const addDays = (day, n) => dayString(dayNumber(day) + n);
export const daysBetween = (from, to) => dayNumber(to) - dayNumber(from);

// Calendar months, clamped to the end of a shorter month (Aug 31 - 6 = Feb 28/29).
export const addMonths = (day, n) => {
    const [y, m, d] = day.split("-").map(Number);
    const first = new Date(Date.UTC(y, m - 1 + n, 1));
    const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, lastDay)))
        .toISOString()
        .slice(0, 10);
};

// Addis Ababa calendar day (UTC+3 all year).
export const todayEat = (now = Date.now()) => new Date(now + 3 * 3600 * 1000).toISOString().slice(0, 10);

const ROMAN = { I: 1, V: 5, X: 10, L: 50 };

const romanValue = (s) => {
    const letters = String(s || "").toUpperCase();
    if (!/^[IVXL]+$/.test(letters)) return null;
    let total = 0;
    for (let i = 0; i < letters.length; i += 1) {
        const v = ROMAN[letters[i]];
        const next = ROMAN[letters[i + 1]] || 0;
        total += v < next ? -v : v;
    }
    return total > 0 ? total : null;
};

// 'VIII' -> 8, 'V Level II' -> 5.2, 'Grade IX' -> 9; anything else -> null.
// The levels of grade V sit between V and VI, as they do in HRIS.
export const gradeRank = (name) => {
    const m = /^\s*(?:grade\s+)?([IVXL]+)\b(?:\s*[-,]?\s*level\s*([IVX]+|\d+))?\s*$/i.exec(String(name || ""));
    if (!m) return null;
    const main = romanValue(m[1]);
    if (!main) return null;
    let sub = 0;
    if (m[2]) sub = /^\d+$/.test(m[2]) ? Number(m[2]) : romanValue(m[2]) || 0;
    return main + Math.min(sub, 9) / 10;
};

export const sortGrades = (names) =>
    [...new Set(names.map((n) => String(n || "").trim()).filter(Boolean))].sort((a, b) => {
        const ra = gradeRank(a);
        const rb = gradeRank(b);
        if (ra == null && rb == null) return a.localeCompare(b);
        if (ra == null) return 1;
        if (rb == null) return -1;
        return ra - rb;
    });

const gradeMatches = (rank, rule) => {
    const target = gradeRank(rule.grade);
    if (rank == null || target == null) return false;
    if (rule.op === "at_or_below") return rank <= target;
    if (rule.op === "exactly") return rank === target;
    return rank >= target;
};

// The waiting period after hire that applies to this employee, and why.
// Every matching rule counts; the shortest wins (the policy reads "a manager,
// OR a section head, OR grade VIII and above: 60 days; everyone else: 90").
// -> { days, kind: 'grade' | 'position' | 'default', label }
export const waitingRule = (who, settings) => {
    const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
    const candidates = [];

    const rank = gradeRank(who.job_grade);
    (s.grade_rules || []).forEach((rule) => {
        if (gradeMatches(rank, rule)) {
            candidates.push({
                days: Number(rule.days),
                kind: "grade",
                label: `Job grade ${who.job_grade} (${OP_LABEL[rule.op] || OP_LABEL.at_or_above} ${rule.grade})`,
            });
        }
    });

    const position = String(who.position || "").toLowerCase();
    const keyword = (s.position_keywords || []).find((k) => k && position.includes(String(k).toLowerCase()));
    if (keyword) {
        candidates.push({
            days: Number(s.position_days),
            kind: "position",
            label: `Position "${who.position}" (${keyword})`,
        });
    }

    if (!candidates.length) {
        return { days: Number(s.default_days), kind: "default", label: "Standard waiting period" };
    }
    return candidates.reduce((best, c) => (c.days < best.days ? c : best));
};

// -> { known: false } when HRIS has no date of hire, else
//    { known, employment_date, required_days, rule, days_served, eligible_on,
//      days_left, eligible }
export const eligibilityFor = (who, settings, today = todayEat()) => {
    if (!who || !isoDay(who.employment_date)) return { known: false };
    const rule = waitingRule(who, settings);
    const eligibleOn = addDays(who.employment_date, rule.days);
    const daysLeft = Math.max(0, daysBetween(today, eligibleOn));
    return {
        known: true,
        employment_date: who.employment_date,
        required_days: rule.days,
        rule,
        days_served: Math.max(0, daysBetween(who.employment_date, today)),
        eligible_on: eligibleOn,
        days_left: daysLeft,
        eligible: daysLeft === 0,
    };
};

// The earliest marriage date still inside the window on `filedDay`.
export const earliestMarriageDate = (filedDay, windowMonths) => addMonths(filedDay, -Number(windowMonths));

const NAME_RX = /^[\p{L}\p{M}][\p{L}\p{M}\s.'-]*$/u;

const clean = (v, max) =>
    String(v == null ? "" : v)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);

// What the employee typed, checked. `filedDay` is the day the request was
// first filed: an amended request is measured from the original filing, so a
// correction asked for by HR never pushes the marriage out of the window.
// -> { fields } or { message }
export const readMarriageFields = (body, windowMonths, filedDay, today = todayEat()) => {
    const names = {
        spouse_first_name: clean(body.spouse_first_name, 60),
        spouse_middle_name: clean(body.spouse_middle_name, 60),
        spouse_last_name: clean(body.spouse_last_name, 60),
    };
    const labels = {
        spouse_first_name: "first name",
        spouse_middle_name: "middle (father's) name",
        spouse_last_name: "last (grandfather's) name",
    };
    for (const key of Object.keys(names)) {
        if (!names[key]) return { message: `Please write your spouse's ${labels[key]}.` };
        if (!NAME_RX.test(names[key])) return { message: `Your spouse's ${labels[key]} can only contain letters.` };
    }

    const marriage_date = clean(body.marriage_date, 10);
    if (!isoDay(marriage_date)) return { message: "Please give the date of marriage." };
    if (marriage_date > today) return { message: "The date of marriage cannot be in the future." };
    const earliest = earliestMarriageDate(filedDay, windowMonths);
    if (marriage_date < earliest) {
        return {
            message: `The marriage allowance must be requested within ${windowMonths} months of the marriage. A marriage before ${earliest} is no longer eligible.`,
            code: "outside_window",
        };
    }

    const registration_date = clean(body.registration_date, 10);
    if (!isoDay(registration_date)) return { message: "Please give the date the marriage was registered." };
    if (registration_date > today) return { message: "The registration date cannot be in the future." };
    if (registration_date < marriage_date) {
        return { message: "The registration date cannot be before the date of marriage." };
    }

    return { fields: { ...names, marriage_date, registration_date } };
};
