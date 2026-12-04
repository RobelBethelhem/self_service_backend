// Cash indemnity rules — pure functions, no database or HRIS access.
//
// An employee may ask for the cash indemnity accumulated in cash positions
// once they have moved to a non-cash position: the share due grows with the
// full months served in the new position (release rules, e.g. half after 6
// months, all of it after 12).
import { addDays, addMonths, daysBetween, isoDay, todayEat } from "./marriageAllowanceRules.js";

export { todayEat };

export const DEFAULT_RELEASE_RULES = [
    { after_months: 6, percent: 50 },
    { after_months: 12, percent: 100 },
];

export const DEFAULT_SETTINGS = {
    cash_positions: [],
    release_rules: DEFAULT_RELEASE_RULES,
    require_direct_move: true,
};

// HRIS spells one position several ways ("CSO III- Cash", "CSO III - Cash ",
// "Customer Service Officer-II" / "Customer Service Officer II"): compare
// ignoring case, spacing and hyphens.
export const tidyPosition = (name) => String(name == null ? "" : name).replace(/\s+/g, " ").trim();
export const positionKey = (name) =>
    tidyPosition(name)
        .toLowerCase()
        .replace(/\s*[-\u2013\u2014]\s*/g, " ")
        .replace(/\s*,\s*/g, ", ")
        .replace(/\s*\(\s*/g, " (")
        .replace(/\s*\)/g, ")")
        .replace(/\s+/g, " ")
        .trim();

// Names that look like cash positions, offered as suggestions in the settings
// (the admin decides): cash / cashier / teller, and Customer Service Officer
// I and II — not the Accounts or Operation posts.
export const looksLikeCash = (name) => {
    const n = tidyPosition(name);
    if (/\b(cash|cashier|teller)\b/i.test(n)) return true;
    if (/\b(accounts?|operations?)\b/i.test(n)) return false;
    return /\b(customer service officer|cso)\s*-?\s*(i|ii)\b/i.test(n);
};

export const cashKeySet = (positions) => new Set((positions || []).map(positionKey).filter(Boolean));

// Complete calendar months from `from` to `to`, counted like addMonths: Jan 31
// -> Feb 27 is 0, -> Feb 28 is 1 (the end of the shorter month).
export const fullMonthsBetween = (from, to) => {
    if (!isoDay(from) || !isoDay(to) || to < from) return 0;
    const [fy, fm] = from.split("-").map(Number);
    const [ty, tm] = to.split("-").map(Number);
    let n = Math.max(0, (ty - fy) * 12 + (tm - fm));
    while (n > 0 && addMonths(from, n) > to) n -= 1;
    while (addMonths(from, n + 1) <= to) n += 1;
    return n;
};

export const sortRules = (rules) =>
    [...(rules || [])]
        .filter((r) => r && Number.isFinite(Number(r.after_months)) && Number.isFinite(Number(r.percent)))
        .map((r) => ({ after_months: Number(r.after_months), percent: Number(r.percent) }))
        .sort((a, b) => a.after_months - b.after_months);

// The share due after `months` in the new position, and the next step up.
export const releaseFor = (rules, months) => {
    const sorted = sortRules(rules);
    let due = null;
    sorted.forEach((r) => {
        if (r.after_months <= months && (!due || r.percent > due.percent)) due = r;
    });
    const next = sorted.find((r) => r.after_months > months && r.percent > (due ? due.percent : 0)) || null;
    return { due, next, first: sorted[0] || null };
};

export const ruleLabel = (r) =>
    r ? `${r.percent === 100 ? "all" : `${r.percent}%`} after ${r.after_months} month${r.after_months === 1 ? "" : "s"} in the new position` : "";

// Positions oldest first; the current one is the open posting (no end date)
// that started last, or else the last one.
export const orderHistory = (rows) => {
    const list = (rows || [])
        .filter((r) => r && isoDay(r.from))
        .map((r) => ({ id: r.id, position: tidyPosition(r.position), from: r.from, to: isoDay(r.to) ? r.to : null }))
        .sort((a, b) => (a.from === b.from ? Number(a.id || 0) - Number(b.id || 0) : a.from < b.from ? -1 : 1));
    let current = -1;
    list.forEach((r, i) => {
        if (!r.to) current = i;
    });
    if (current < 0) current = list.length - 1;
    return { list: list.slice(0, current + 1), current };
};

// Where the employee stands. code:
//   no_history  HRIS lists no positions
//   in_cash     the current position is a cash position
//   never_cash  no cash position before the current one
//   not_direct  left cash, but the position right before the current one is
//               not a cash position (and the settings require a direct move)
//   too_early   moved out of cash, but the first release is not due yet
//   ok          a share is due (the route subtracts what was paid before)
export const cashExitFor = (rows, settings, today = todayEat()) => {
    const cash = cashKeySet(settings.cash_positions);
    const { list, current } = orderHistory(rows);
    const history = list.map((r, i) => ({ ...r, cash: cash.has(positionKey(r.position)), current: i === current }));
    const base = { history, current: current >= 0 ? history[current] : null };
    if (!history.length) return { ...base, code: "no_history" };
    if (history[current].cash) return { ...base, code: "in_cash" };

    let last = -1;
    for (let i = current - 1; i >= 0; i -= 1) {
        if (history[i].cash) {
            last = i;
            break;
        }
    }
    if (last < 0) return { ...base, code: "never_cash" };

    let first = last;
    while (first > 0 && history[first - 1].cash) first -= 1;
    const moved = history[last + 1];
    const cashTo = history[last].to || addDays(moved.from, -1);
    const exit = {
        key: moved.from,
        cash_positions: history.slice(first, last + 1).map((r) => ({
            position: r.position,
            from: r.from,
            to: r.to || addDays(moved.from, -1),
        })),
        cash_from: history[first].from,
        cash_to: cashTo,
        cash_months: fullMonthsBetween(history[first].from, addDays(cashTo, 1)),
        new_position: moved.position,
        new_position_from: moved.from,
        direct: last + 1 === current,
    };
    if (settings.require_direct_move && !exit.direct) return { ...base, code: "not_direct", exit };

    const months = fullMonthsBetween(moved.from, today);
    const { due, next, first: firstRule } = releaseFor(settings.release_rules, months);
    const nextOn = next ? addMonths(moved.from, next.after_months) : null;
    const out = {
        ...base,
        exit,
        months_in_new: months,
        release: due,
        next_release: next ? { ...next, on: nextOn, days_left: daysBetween(today, nextOn) } : null,
    };
    if (!due) {
        const on = firstRule ? addMonths(moved.from, firstRule.after_months) : null;
        return { ...out, code: "too_early", eligible_on: on, days_left: on ? daysBetween(today, on) : null };
    }
    return { ...out, code: "ok" };
};

export const payableFor = (accumulated, percent) => Math.round(Number(accumulated) * Number(percent)) / 100;
