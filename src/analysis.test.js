import test from 'node:test';
import assert from 'node:assert/strict';
import { dueReportKey, classifyClick, groupClicks, providerSuspicion, silentClients, summarize } from './analysis.js';
import { buildReport, splitMessage } from './report.js';
import { runChecks } from './checks.js';

const T0 = Date.parse('2026-11-12T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const ev = (o) => ({ client_id: 'c1', user_id: 'u1', device_id: 'd1', click_at: iso(T0), outcome: 'delivered', latency_ms: 4000, ...o });

test('a click is delivered if any request got the code; latency is the fastest delivery', () => {
    const clicks = groupClicks([ev({ outcome: 'no_code', latency_ms: 25000 }), ev({ outcome: 'delivered', latency_ms: 31000 }), ev({ outcome: 'redelivered', latency_ms: 40000 })]);
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].delivered, true);
    assert.equal(clicks[0].latencyMs, 31000);
});

test('events without a click are ignored', () => {
    assert.equal(groupClicks([ev({ click_at: null })]).length, 0);
});

test('late = delivered but over 20 seconds', () => {
    const [c] = groupClicks([ev({ latency_ms: 21000 })]);
    assert.equal(classifyClick(c, [], T0 + 60_000), 'late');
    const [d] = groupClicks([ev({ latency_ms: 19000 })]);
    assert.equal(classifyClick(d, [], T0 + 60_000), 'ok');
});

test('undelivered click: message arrived (our side) vs nothing arrived (telecom side) vs too recent', () => {
    const [c] = groupClicks([ev({ outcome: 'no_code', latency_ms: 25000 })]);
    assert.equal(classifyClick(c, [{ user_id: 'u1', created_at: iso(T0 + 10_000) }], T0 + 600_000), 'arrived_not_delivered');
    assert.equal(classifyClick(c, [{ user_id: 'u2', created_at: iso(T0 + 10_000) }], T0 + 600_000), 'not_arrived');
    assert.equal(classifyClick(c, [], T0 + 60_000), 'pending');
});

test('provider suspicion needs several different customers close in time', () => {
    const mk = (client, ms) => ({ clientId: client, clickAt: iso(T0 + ms) });
    assert.equal(providerSuspicion([mk('a', 0), mk('a', 1000), mk('a', 2000)]), false);
    assert.equal(providerSuspicion([mk('a', 0), mk('b', 60_000), mk('c', 120_000)]), true);
    assert.equal(providerSuspicion([mk('a', 0), mk('b', 3600_000), mk('c', 7200_000)]), false);
});

test('silent customer: used to get codes, none in 24h, only judged Mon-Thu', () => {
    const wed = new Date('2026-11-11T12:00:00Z'); // Wednesday
    const sat = new Date('2026-11-14T12:00:00Z'); // Saturday
    const old = Array.from({ length: 12 }, (_, i) => ({ user_id: 'u1', created_at: iso(wed.getTime() - (2 + i) * 24 * 3600_000 + 1000) }));
    const clients = [{ id: 'c1', name: 'A', user_id: 'u1', status: 'active' }];
    assert.equal(silentClients(clients, old, wed).length, 1);
    assert.equal(silentClients(clients, old, sat).length, 0);
    const recent = [...old, { user_id: 'u1', created_at: iso(wed.getTime() - 3600_000) }];
    assert.equal(silentClients(clients, recent, wed).length, 0);
});

test('report has counts, per-client lines, and never contains codes or phone numbers', () => {
    const events = [ev({ latency_ms: 3000 }), ev({ click_at: iso(T0 + 30 * 60_000), outcome: 'no_code', latency_ms: 25000 })];
    const text = buildReport({ title: 'בדיקה', events, smsLogs: [], clients: [{ id: 'c1', name: 'צעדים' }], devices: [{ id: 'd1', device_name: 'Chrome A' }], checks: [], now: T0 + 3600_000 });
    assert.match(text, /צעדים/);
    assert.match(text, /לא הגיעה הודעה כלל.*: 1/);
    assert.match(text, /1 מתוך 2 בקשות קוד קיבלו קוד/);
    assert.doesNotMatch(text, /\b\d{6}\b/);
    assert.equal(summarize({ events, smsLogs: [], now: T0 + 3600_000 }).total, 2);
});

test('ownerless messages are counted in the report, only when there are any', () => {
    const base = { title: 't', events: [ev({})], clients: [], devices: [], checks: [], now: T0 + 900_000 };
    const smsLogs = [{ user_id: null, created_at: iso(T0) }, { user_id: 'u1', created_at: iso(T0) }];
    assert.match(buildReport({ ...base, smsLogs, ownerless: 1 }), /לא מופיעות באף פורטל: 1/);
    assert.match(buildReport({ ...base, events: [], smsLogs, ownerless: 2 }), /לא מופיעות באף פורטל: 2/);
    // ads without a code are not counted: the count comes from the filtered query, not from every ownerless row
    assert.doesNotMatch(buildReport({ ...base, smsLogs }), /לא מופיעות באף פורטל/);
});

test('the ownerless check alerts with times only, and stays silent when the read fails', async () => {
    const run = (orphanRows) =>
        runChecks({
            env: {},
            now: new Date('2026-11-11T10:30:00Z'),
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', checks: {} }) }),
            db: {
                select: async (table, query) => {
                    if (!query.includes('user_id=is.null')) return [];
                    // only rows that have a code, and the code itself is never selected
                    assert.ok(query.includes('otp_code=not.is.null') && query.includes('otp_code=neq.'));
                    assert.ok(!/select=[^&]*otp_code/.test(query));
                    assert.equal(query.includes('virtual_number'), false);
                    return orphanRows();
                },
            },
        });
    const found = (await run(() => [{ user_id: null, created_at: '2026-11-11T10:21:00Z' }, { user_id: null, created_at: '2026-11-11T10:14:00Z' }])).find((c) => c.key === 'orphan_sms');
    assert.equal(found.ok, false);
    assert.equal(found.critical, false);
    assert.match(found.detail, /2 ב-30 הדקות האחרונות [(]12:14, 12:21[)]/);
    assert.equal(found.eachTime, true);
    assert.equal((await run(() => [])).find((c) => c.key === 'orphan_sms').ok, true);
    // runs are often hours apart: look back to the previous run, but never more than 24 hours
    const sinceOf = async (lastRunAt) => {
        let query = '';
        await runChecks({
            env: {}, now: new Date('2026-11-11T10:30:00Z'), lastRunAt,
            fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok', checks: {} }) }),
            db: { select: async (_t, q) => { if (q.includes('user_id=is.null')) query = q; return []; } },
        });
        return query.match(/created_at=gte.([^&]+)/)[1];
    };
    assert.equal(await sinceOf(null), '2026-11-11T10:00:00.000Z');
    // frequent runs must not overlap, or the same message is alerted again and again
    assert.equal(await sinceOf(Date.parse('2026-11-11T10:25:00Z')), '2026-11-11T10:25:00.000Z');
    assert.equal(await sinceOf(Date.parse('2026-11-11T03:00:00Z')), '2026-11-11T03:00:00.000Z');
    assert.equal(await sinceOf(Date.parse('2026-11-01T00:00:00Z')), '2026-11-10T10:30:00.000Z');
    const failed = await run(() => { throw new Error('x'); });
    assert.equal(failed.some((c) => c.key === 'orphan_sms'), false);
});

test('a report whose hour passed is still due on a later run (after midnight, next day)', () => {
    const at = (s) => new Date(s); // Israel is UTC+2 on these dates
    assert.equal(dueReportKey(at('2026-11-30T17:00:00Z'), 19), '2026-11-30'); // 19:00
    assert.equal(dueReportKey(at('2026-11-30T16:59:00Z'), 19), '2026-11-29'); // 18:59
    assert.equal(dueReportKey(at('2026-12-01T00:32:00Z'), 19), '2026-11-30'); // 02:32 next day
    // weekly = Thursday 22:00; a run on Thursday 21:50 must not lose it
    assert.equal(dueReportKey(at('2026-11-26T19:50:00Z'), 22, 'Thu'), '2026-11-19');
    assert.equal(dueReportKey(at('2026-11-27T02:25:00Z'), 22, 'Thu'), '2026-11-26');
    assert.equal(dueReportKey(at('2026-12-01T09:00:00Z'), 22, 'Thu'), '2026-11-26');
});

test('long messages are split under the Telegram limit', () => {
    const parts = splitMessage(Array.from({ length: 600 }, (_, i) => `line ${i} xxxxxxxxxxxxxxxxxxxxxxxxxxx`).join('\n'));
    assert.ok(parts.length > 1 && parts.every((p) => p.length <= 4096));
});

test('a failed click right after a successful click of the same device is a re-click, not a failure', () => {
    const events = [ev({ latency_ms: 3000 }), ev({ click_at: iso(T0 + 40_000), outcome: 'no_code', latency_ms: 25000 })];
    const s = summarize({ events, smsLogs: [], now: T0 + 3600_000 });
    assert.equal(s.tally.repeat, 1);
    assert.equal(s.tally.not_arrived, 0);
    const far = [ev({ latency_ms: 3000 }), ev({ click_at: iso(T0 + 30 * 60_000), outcome: 'no_code', latency_ms: 25000 })];
    assert.equal(summarize({ events: far, smsLogs: [], now: T0 + 3600_000 }).tally.not_arrived, 1);
});

test('a click abandoned within seconds is not a failure and is not counted as judgeable', () => {
    const events = [
        ev({ outcome: 'no_code', latency_ms: 2000, waited_ms: 2000 }),
        ev({ click_at: iso(T0 + 120_000), latency_ms: 5000, waited_ms: 5000 }),
    ];
    const [c] = groupClicks([events[0]]);
    assert.equal(classifyClick(c, [], T0 + 600_000), 'abandoned');
    const s = summarize({ events, smsLogs: [], now: T0 + 600_000 });
    assert.equal(s.tally.abandoned, 1);
    assert.equal(s.tally.not_arrived, 0);
    // a full 25s wait with no code is still a failure
    const [d] = groupClicks([ev({ outcome: 'no_code', latency_ms: 25000, waited_ms: 25000 })]);
    assert.equal(classifyClick(d, [], T0 + 600_000), 'not_arrived');
});

test('SMS that reached us after the browser stopped asking is its own kind, not a delivery bug', () => {
    const events = [
        ev({ outcome: 'no_code', latency_ms: 25000, waited_ms: 25000, created_at: iso(T0 + 28_000) }),
        ev({ outcome: 'aborted', latency_ms: 60000, waited_ms: 15000, created_at: iso(T0 + 85_000), reason: 'client_left' }),
    ];
    const late = [{ user_id: 'u1', created_at: iso(T0 + 137_000) }];
    const [c] = groupClicks(events);
    assert.equal(classifyClick(c, late, T0 + 900_000), 'arrived_after_left');
    // message that arrived while the browser was still asking but was not handed out stays "our side"
    const during = [{ user_id: 'u1', created_at: iso(T0 + 60_000) }];
    assert.equal(classifyClick(c, during, T0 + 900_000), 'arrived_not_delivered');
    const s = summarize({ events, smsLogs: late, now: T0 + 900_000 });
    assert.equal(s.tally.arrived_after_left, 1);
    assert.equal(s.abortedRequests, 1);
});

test('report shows delivery lag and parked codes, never codes or numbers', () => {
    const events = [
        ev({ outcome: 'delivered', latency_ms: 9000, waited_ms: 8000, sms_to_delivery_ms: 1500, parked_count: 1, created_at: iso(T0 + 9_000) }),
    ];
    const text = buildReport({ title: 't', events, smsLogs: [], clients: [], devices: [], checks: [], now: T0 + 900_000 });
    assert.match(text, /החלק שלנו/);
    assert.match(text, /כלל "התור" פעל/);
    assert.ok(!/\d{6}/.test(text.replace(/\d{2}:\d{2}/g, '')));
});
