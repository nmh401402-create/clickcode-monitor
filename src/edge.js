// HTTP entry point for the Supabase Edge Function. Plain JavaScript so it can be tested with Node.
//   x-monitor-secret                  -> from the database scheduler: ?action=run (default) | setup | unset
//   x-telegram-bot-api-secret-token   -> from Telegram: the owner pressed a button
// Both must equal MONITOR_SECRET. Responses and logs never contain data about customers or messages.
import { createDb } from './db.js';
import { createNotifier } from './notify.js';
import { createRunner } from './runner.js';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function serviceKey(env) {
    if (env.SUPABASE_SERVICE_ROLE_KEY) return env.SUPABASE_SERVICE_ROLE_KEY;
    try {
        return JSON.parse(env.SUPABASE_SECRET_KEYS || '{}').default || '';
    } catch {
        return '';
    }
}

// Compare without leaking how many characters matched.
function sameSecret(given, expected) {
    if (typeof given !== 'string' || given.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
}

export function createHandler({ env, fetchImpl = fetch, waitUntil = null }) {
    return async function handle(request) {
        const secret = env.MONITOR_SECRET || '';
        if (secret.length < 24) return json(500, { error: 'MONITOR_SECRET is missing or shorter than 24 characters' });

        const fromTelegram = sameSecret(request.headers.get('x-telegram-bot-api-secret-token'), secret);
        const fromScheduler = sameSecret(request.headers.get('x-monitor-secret'), secret);
        if (!fromTelegram && !fromScheduler) return json(401, { error: 'unauthorized' });

        const key = serviceKey(env);
        const missing = [!env.SUPABASE_URL && 'SUPABASE_URL', !key && 'service key', !env.TELEGRAM_BOT_TOKEN && 'TELEGRAM_BOT_TOKEN', !env.TELEGRAM_CHAT_ID && 'TELEGRAM_CHAT_ID'].filter(Boolean);
        if (missing.length) return json(500, { error: `not configured: ${missing.join(', ')}` });

        const db = createDb(env.SUPABASE_URL, key, fetchImpl);
        const notifier = createNotifier(env, fetchImpl);
        const runner = createRunner({ env, db, notifier, fetchImpl });

        if (fromTelegram) {
            const update = await request.json().catch(() => null);
            const text = String(update?.message?.text || '').trim();
            // Anyone who is not the owner is ignored (still 200, so Telegram does not retry).
            if (!text || String(update?.message?.chat?.id) !== String(env.TELEGRAM_CHAT_ID)) return json(200, { ok: true });
            const reply = (async () => {
                try {
                    await notifier.telegram(await runner.answer(text));
                } catch (e) {
                    await notifier.telegram(`לא הצלחתי לבדוק עכשיו: ${e.message}`);
                }
            })();
            if (waitUntil) waitUntil(reply);
            else await reply;
            return json(200, { ok: true });
        }

        const action = new URL(request.url).searchParams.get('action') || 'run';
        if (action === 'setup' || action === 'unset') {
            const method = action === 'setup' ? 'setWebhook' : 'deleteWebhook';
            const body = action === 'setup'
                ? { url: `${env.SUPABASE_URL.replace(/\/+$/, '')}/functions/v1/monitor`, secret_token: secret, allowed_updates: ['message'] }
                : {};
            const res = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(15_000),
            }).catch(() => null);
            return json(res?.ok ? 200 : 502, { ok: Boolean(res?.ok), action });
        }
        if (action !== 'run') return json(400, { error: 'unknown action' });

        try {
            // A failed read must stop the run: an empty state would send every report and alert again.
            const state = await db.readState('monitor');
            try {
                const checks = await runner.runCycle(state);
                return json(200, { ok: true, failing: checks.filter((c) => !c.ok).length, total: checks.length });
            } finally {
                await db.setState('monitor', state);
            }
        } catch (e) {
            console.error('monitor run failed:', e.message);
            return json(500, { error: 'run failed' });
        }
    };
}
