// Who is using the help button, as HRIS has them: name, department, position,
// job grade and date of hire. Stored with every FAQ event and Ask AI
// conversation so FAQ Analytics can break usage down by department, position
// and years of service.
//
// Cached per portal user for six hours (five minutes when HRIS could not be
// reached), so typing in the FAQ search box never costs an HRIS query.
import User from "../../models/rms/User.js";
import { getReportPool } from "./hrisReportPool.js";
import { loadEmployeeIdentity, normalizeLogin } from "./employeeProfile.js";

const TTL_MS = 6 * 3600 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 5000;

const cache = new Map(); // user id -> { until, value }

const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ");

// -> { user_id, domain_user, name, employee_id, department, position,
//      job_grade, employment_date } or null when the portal user is unknown.
// HRIS fields are "" when HRIS has no record or cannot be reached.
export const viewerFor = async (userId) => {
    const key = String(userId || "");
    if (!key) return null;
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.value;

    const user = await User.findById(key).select("user first_name last_name employee_id").lean();
    if (!user) return null;
    const login = normalizeLogin(user.user);
    let value = {
        user_id: user._id,
        domain_user: login.toLowerCase(),
        name: fullName(user) || login,
        employee_id: user.employee_id || "",
        department: "",
        position: "",
        job_grade: "",
        employment_date: "",
    };
    let ttl = TTL_MS;
    if (login) {
        try {
            const who = await loadEmployeeIdentity(await getReportPool(), login, user.employee_id);
            if (who) {
                value = {
                    ...value,
                    name: who.name || value.name,
                    employee_id: who.employee_id || value.employee_id,
                    department: who.department || "",
                    position: who.position || "",
                    job_grade: who.job_grade || "",
                    employment_date: who.employment_date || "",
                };
            }
        } catch (e) {
            ttl = RETRY_MS;
        }
    }

    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(key, { until: Date.now() + ttl, value });
    return value;
};

export const snapshotFields = (v) => ({
    name: v.name,
    department: v.department,
    position: v.position,
    job_grade: v.job_grade,
    employment_date: v.employment_date,
});
