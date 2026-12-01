import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from './edge.js';
import { watchdogProblem } from './watchdog.js';

// Fake data only: every address is answered by this stand-in.
function setup({ stateFails = false } = {}) {
    const sent = [];
    const saved = [];
    const queries = [];
    let state = {};
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    const fetchImpl = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('api.telegram.org')) {
            sent.push({ method: u.split('/').pop(), body: JSON.parse(opts.body) });
            return ok({ ok: true });
        }
        if (u.includes('/rest/v1/monitor_state')) {
            if (opts.method === 'POST') {
                state = JSON.parse(opts.body).value;
                saved.push(structuredClone(state));
                return ok({});
            }
            if (stateFails) return { ok: false, status: 503, json: async () => ({}) };
            return ok(Object.keys(state).length ? [{ value: structuredClone(state) }] : []);
        }
        if (u.includes('/rest/v1/')) {
            queries.push(u);
            return ok([]);
        }
        return ok({ status: 'ok', checks: {} });
    };
    const env = { MONITOR_SECRET: 's'.repeat(32), SUPABASE_URL: 'https://x.supabase.test', SUPABASE_SERVICE_ROLE_KEY: 'k', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '42' };
    const handle = createHandler({ env, fetchImpl });
    const call = (headers = {}, body = {}, query = '') =>
        handle(new Request('https://x.supabase.test/functions/v1/monitor' + query, { method: 'POST', headers, body: JSON.stringify(body) }));
    return {
        call, sent, saved, queries, env,
        scheduler: { 'x-monitor-secret': env.MONITOR_SECRET },
        telegram: { 'x-telegram-bot-api-secret-token': env.MONITOR_SECRET },
    };
}

test('nothing happens without the right secret', async () => {
    const s = setup();
    assert.equal((await s.call()).status, 401);
    assert.equal((await s.call({ 'x-monitor-secret': 'w'.repeat(32) })).status, 401);
    s.env.MONITOR_SECRET = '';
    assert.equal((await s.call(s.scheduler)).status, 500);
    assert.equal(s.sent.length + s.saved.length + s.queries.length, 0);
});

test('a scheduled run saves its state, and the next run does not repeat reports or re-read 14 days', async () => {
    const s = setup();
    const first = await s.call(s.scheduler);
    assert.equal(first.status, 200);
    assert.ok(s.saved[0].heartbeat && s.saved[0].lastRunAt && s.saved[0].lastDaily && s.saved[0].lastWeekly);
    assert.deepEqual(Object.keys(await first.json()).sort(), ['failing', 'ok', 'total']);
    const reports = s.sent.length;
    const silentQuery = (q) => q.includes('select=id,name,user_id,status');
    assert.ok(s.queries.some(silentQuery));
    s.queries.length = 0;
    await s.call(s.scheduler);
    assert.equal(s.sent.length, reports);
    assert.equal(s.queries.some(silentQuery), false);
});

test('a state that cannot be read stops the run instead of sending everything again', async () => {
    const s = setup({ stateFails: true });
    assert.equal((await s.call(s.scheduler)).status, 500);
    assert.equal(s.sent.length + s.saved.length, 0);
});

test('telegram: only the owner gets an answer', async () => {
    const s = setup();
    await s.call(s.telegram, { message: { chat: { id: 7 }, text: 'מצב עכשיו' } });
    assert.equal(s.sent.length, 0);
    await s.call(s.telegram, { message: { chat: { id: 42 }, text: 'מצב עכשיו' } });
    assert.equal(s.sent.length, 1);
    assert.match(s.sent[0].body.text, /מצב עכשיו/);
    assert.equal(s.saved.length, 0);
});

test('setup connects the telegram buttons to the function, protected by the same secret', async () => {
    const s = setup();
    assert.equal((await s.call(s.scheduler, {}, '?action=setup')).status, 200);
    assert.equal(s.sent[0].method, 'setWebhook');
    assert.equal(s.sent[0].body.url, 'https://x.supabase.test/functions/v1/monitor');
    assert.equal(s.sent[0].body.secret_token, s.env.MONITOR_SECRET);
});

test('watchdog: quiet while the heartbeat is fresh, alerts when it is old or unreadable', () => {
    const now = Date.parse('2026-12-01T10:00:00Z');
    assert.equal(watchdogProblem({ heartbeat: now - 5 * 60_000 }, now), null);
    assert.match(watchdogProblem({ heartbeat: now - 60 * 60_000 }, now), /60 דקות/);
    assert.ok(watchdogProblem({}, now));
});
