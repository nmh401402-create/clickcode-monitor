// One monitoring cycle: checks, alerts, reports and Telegram answers.
// Shared by the command line (GitHub Actions) and the Supabase Edge Function.
import { runChecks } from './checks.js';
import { buildReport } from './report.js';
import { dueReportKey } from './analysis.js';

const REMIND_MS = 3 * 3600_000;
// The "silent customer" check reads 14 days of rows, so it runs about once an hour, not on every run.
const SILENT_EVERY_MS = 59 * 60_000;

export const ICON = { ok: '✅', warn: '⚠️', bad: '🔴' };

const HELP = 'אפשר ללחוץ על הכפתורים למטה:\nמצב עכשיו — מה קורה כרגע\nדוח יומי — 24 שעות אחרונות\nדוח שבועי — 7 ימים אחרונים';

export function statusLines(checks) {
    return checks
        .filter((c) => !c.key.startsWith('silent:') || !c.ok)
        .map((c) => `${c.ok ? ICON.ok : c.critical ? ICON.bad : ICON.warn} ${c.name}: ${c.detail}`)
        .join('\n');
}

export function createRunner({ env, db, notifier, fetchImpl = fetch }) {
    async function loadData(hours, now) {
        const since = new Date(now - hours * 3600_000).toISOString();
        const [events, smsLogs, clients, devices, ownerless] = await Promise.all([
            db.select('otp_events', `select=*&created_at=gte.${since}`).catch(() => []),
            db.select('sms_logs', `select=user_id,created_at&created_at=gte.${since}`, { max: 60000 }),
            db.select('clients', 'select=id,name,user_id,status'),
            db.select('device_tokens', 'select=id,device_name'),
            // Messages with a code and no owner (only the count is used).
            db.select('sms_logs', `select=created_at&user_id=is.null&otp_code=not.is.null&otp_code=neq.&created_at=gte.${since}`, { max: 1000 }).catch(() => []),
        ]);
        return { events, smsLogs, clients, devices, ownerless: ownerless.length };
    }

    async function report(title, hours, checks) {
        const now = Date.now();
        return buildReport({ title, checks, now, ...(await loadData(hours, now)) });
    }

    async function handleAlerts(checks, state, nowMs) {
        state.checks ||= {};
        for (const c of checks) {
            const prev = (state.checks[c.key] ||= { fails: 0, alerted: false, lastAlertAt: 0 });
            // eachTime: every failure is about new items since the previous run: alert at once, no "back to normal".
            if (c.eachTime) {
                if (!c.ok) await notifier.telegram(`${ICON.warn} התראה\n${c.name}: ${c.detail}`);
                continue;
            }
            if (!c.ok) {
                prev.fails++;
                const need = c.critical ? 1 : 2;
                const due = !prev.alerted ? prev.fails >= need : c.critical && nowMs - prev.lastAlertAt > REMIND_MS;
                if (due) {
                    const text = `${c.critical ? ICON.bad + ' תקלה חמורה' : ICON.warn + ' התראה'}\n${c.name}: ${c.detail}`;
                    await notifier.telegram(text);
                    if (c.critical) await notifier.email(`ClickCode: תקלה — ${c.name}`, text);
                    prev.alerted = true;
                    prev.lastAlertAt = nowMs;
                }
            } else {
                if (prev.alerted) {
                    const text = `✅ חזר לתקין\n${c.name}: ${c.detail}`;
                    await notifier.telegram(text);
                    if (c.critical) await notifier.email(`ClickCode: חזר לתקין — ${c.name}`, text);
                }
                prev.fails = 0;
                prev.alerted = false;
            }
        }
    }

    function dueReports(state, now) {
        const daily = dueReportKey(now, 19);
        const weekly = dueReportKey(now, 22, 'Thu');
        return {
            daily: daily && state.lastDaily !== daily ? daily : null,
            weekly: weekly && state.lastWeekly !== weekly ? weekly : null,
        };
    }

    async function sendReports(due, checks, state) {
        if (due.daily) {
            const text = await report('דוח יומי — 24 שעות אחרונות', 24, checks);
            await notifier.telegram(text);
            await notifier.email(`ClickCode: דוח יומי ${due.daily}`, text);
            state.lastDaily = due.daily;
        }
        if (due.weekly) {
            const text = await report('דוח שבועי — 7 ימים אחרונים', 24 * 7, checks);
            await notifier.telegram(text);
            await notifier.email(`ClickCode: דוח שבועי ${due.weekly}`, text);
            state.lastWeekly = due.weekly;
        }
    }

    /** Mutates state; the caller saves it. */
    async function runCycle(state, { now = new Date(), forceDaily = false } = {}) {
        if (forceDaily) state.lastDaily = null;
        const due = dueReports(state, now);
        const silent = Boolean(due.daily || due.weekly) || now.getTime() - (state.lastSilentAt || 0) >= SILENT_EVERY_MS;
        const checks = await runChecks({ env, db, now, fetchImpl, lastRunAt: state.lastRunAt, silent });
        // Move the mark only after a successful read, so nothing is skipped.
        if (checks.some((c) => c.key === 'orphan_sms')) state.lastRunAt = now.getTime();
        if (silent) state.lastSilentAt = now.getTime();
        state.heartbeat = now.getTime(); // read by the watchdog
        await handleAlerts(checks, state, now.getTime());
        await sendReports(due, checks, state);
        return checks;
    }

    /** Reply to a message the owner sent to the bot. */
    async function answer(text) {
        const t = text.toLowerCase().replace(/^\//, '');
        const check = () => runChecks({ env, db, fetchImpl });
        if (/(status|מצב|סטטוס)/.test(t)) {
            const checks = await check();
            const bad = checks.filter((c) => !c.ok);
            const head = bad.length ? `🔴 יש ${bad.length} בעיות:\n${statusLines(bad)}` : `🟢 הכל תקין (${checks.length} בדיקות עברו)`;
            return `📸 מצב עכשיו\n${head}\n\n${await report('שעתיים אחרונות', 2, null)}`;
        }
        if (/(today|היום|יומי)/.test(t)) return report('סיכום 24 שעות', 24, await check());
        if (/(week|שבוע)/.test(t)) return report('סיכום 7 ימים', 24 * 7, await check());
        return HELP;
    }

    return { runCycle, answer };
}
