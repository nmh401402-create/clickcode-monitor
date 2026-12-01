import { createDb } from './db.js';
import { createNotifier } from './notify.js';
import { createRunner, statusLines } from './runner.js';
import { watchdogProblem } from './watchdog.js';

const env = process.env;
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry');
const LISTEN_SECONDS = Number(env.LISTEN_SECONDS || 0);
const missing = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY'].filter((k) => !env[k]);
if (missing.length) {
    // Not set up yet: skip quietly (exit 0) so GitHub does not email a failure every 5 minutes.
    console.log(`::warning::Monitor not configured yet, missing secrets: ${missing.join(', ')}`);
    process.exit(0);
}

const db = createDb(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY);
const real = createNotifier(env);
const notifier = DRY
    ? { ...real, telegram: async (t) => (console.log('[telegram]\n' + t), true), email: async (s, t) => (console.log('[email]', s, '\n' + t), true) }
    : real;

const { runCycle, answer } = createRunner({ env, db, notifier });

async function listen(state) {
    const deadline = Date.now() + LISTEN_SECONDS * 1000;
    do {
        const wait = LISTEN_SECONDS > 0 ? Math.min(20, Math.max(1, Math.floor((deadline - Date.now()) / 1000))) : 0;
        const updates = await real.getCommands(state.tgOffset || 0, wait);
        for (const u of updates) {
            state.tgOffset = u.updateId + 1;
            if (!u.fromOwner || !u.text) continue; // anyone else is ignored
            try {
                await notifier.telegram(await answer(u.text));
            } catch (e) {
                await notifier.telegram(`לא הצלחתי לבדוק עכשיו: ${e.message}`);
            }
        }
        if (updates.length) await db.setState('monitor', state);
    } while (Date.now() < deadline - 1000);
}

// --watchdog: the monitor runs in Supabase; this run only checks that it is still alive.
// Telegram messages are left alone (the bot is connected to Supabase).
if (args.has('--watchdog')) {
    const problem = watchdogProblem(await db.getState('monitor'), Date.now());
    if (problem) {
        const text = `🔴 תקלה חמורה\nהניטור ב-Supabase: ${problem}`;
        await notifier.telegram(text);
        await notifier.email('ClickCode: הניטור ב-Supabase לא רץ', text);
    }
    console.log(`watchdog: ${problem ? 'problem' : 'ok'}`);
    process.exit(0);
}

const state = await db.getState('monitor');
const checks = await runCycle(state, { now: new Date(), forceDaily: args.has('--force-daily') });
if (DRY) console.log('\n--- checks ---\n' + statusLines(checks));
if (!DRY) await db.setState('monitor', state);
if (real.hasTelegram && !DRY) await listen(state);
if (!DRY) await db.setState('monitor', state);
console.log(`done: ${checks.filter((c) => !c.ok).length} failing of ${checks.length}`);
