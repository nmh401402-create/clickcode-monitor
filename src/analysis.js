// Pure functions: no network, no secrets. Everything here is unit-tested.
export const LATE_MS = 20_000;
const PENDING_MS = 3 * 60_000; // a click this recent may still get its code
export const ABANDON_MS = 10_000; // the person left within this long: not a system failure
const LEFT_MARGIN_MS = 5_000; // the browser retries within ~1s; a message later than this found nobody asking

// Built once: creating a formatter is expensive, and the Edge Function has a small CPU budget.
const ISRAEL_FORMAT = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
});

export function israelParts(date = new Date()) {
    const f = ISRAEL_FORMAT;
    const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
    return {
        dateKey: `${p.year}-${p.month}-${p.day}`,
        hour: Number(p.hour),
        minute: Number(p.minute),
        weekday: p.weekday, // Sun Mon Tue Wed Thu Fri Sat
    };
}

/**
 * Date (Israel) of the latest report slot that already passed: every day at `hour`, or only on `weekday`.
 * A run that comes after midnight (or a day late) still gets yesterday's key, so no report is lost.
 */
export function dueReportKey(now, hour, weekday = null) {
    for (let back = 0; back <= 7 * 24; back++) {
        const p = israelParts(new Date(now.getTime() - back * 3600_000));
        if (p.hour >= hour && (!weekday || p.weekday === weekday)) return p.dateKey;
    }
    return null;
}

/** One row per real click (device + click time). A click is delivered if any request got a code. */
export function groupClicks(events) {
    const map = new Map();
    for (const e of events) {
        if (!e.click_at) continue; // no click -> not a real code request
        const key = `${e.device_id || e.user_id || '-'}|${e.click_at}`;
        let c = map.get(key);
        if (!c) {
            c = { key, clientId: e.client_id, userId: e.user_id, deviceId: e.device_id, clickAt: e.click_at, delivered: false, latencyMs: null, maxWaitedMs: null, lastEventMs: null, parked: 0, aborted: 0, reasons: [] };
            map.set(key, c);
        }
        // Diagnostics (migration 27). All optional: older rows simply do not have them.
        const createdMs = Date.parse(e.created_at);
        if (Number.isFinite(createdMs)) c.lastEventMs = c.lastEventMs == null ? createdMs : Math.max(c.lastEventMs, createdMs);
        if (e.parked_count > 0) c.parked = Math.max(c.parked, e.parked_count);
        if (e.outcome === 'aborted') c.aborted++;
        if (e.reason && !c.reasons.includes(e.reason)) c.reasons.push(e.reason);
        if (e.waited_ms != null) c.maxWaitedMs = c.maxWaitedMs == null ? e.waited_ms : Math.max(c.maxWaitedMs, e.waited_ms);
        if (e.outcome === 'delivered' || e.outcome === 'redelivered') c.delivered = true;
        if (e.outcome === 'delivered' && e.latency_ms != null) {
            c.latencyMs = c.latencyMs == null ? e.latency_ms : Math.min(c.latencyMs, e.latency_ms);
        }
    }
    return [...map.values()];
}

/**
 * Why did a click end with no code?
 *  arrived_not_delivered = a message for this owner arrived around the click but was not handed out (our side)
 *  not_arrived           = nothing arrived (telecom / Ministry / number forwarding)
 *  pending               = too recent to judge
 */
export function classifyClick(click, smsLogs, now = Date.now()) {
    if (click.delivered) return click.latencyMs != null && click.latencyMs > LATE_MS ? 'late' : 'ok';
    // Left within seconds (e.g. stuck at the robot check, then clicked again): nothing to judge.
    if (click.maxWaitedMs != null && click.maxWaitedMs < ABANDON_MS) return 'abandoned';
    const t = Date.parse(click.clickAt);
    if (now - t < PENDING_MS) return 'pending';
    const around = smsLogs.filter(
        (s) => s.user_id === click.userId && Date.parse(s.created_at) >= t - 60_000 && Date.parse(s.created_at) <= t + 5 * 60_000,
    );
    if (!around.length) return 'not_arrived';
    // Every message reached us AFTER the extension had already stopped asking (e.g. a long robot check):
    // not a delivery bug, the person's browser had given up waiting.
    if (click.lastEventMs != null && around.every((s) => Date.parse(s.created_at) > click.lastEventMs + LEFT_MARGIN_MS)) {
        return 'arrived_after_left';
    }
    return 'arrived_not_delivered';
}

/**
 * Messages that reached us but have no owner (unknown number / unresolved mailbox):
 * they are saved, yet no customer sees them in the portal's "recent messages".
 * Rows must have been read WITH the user_id column.
 */
export function ownerlessSms(smsLogs) {
    return smsLogs.filter((s) => s.user_id === null);
}

export function percentile(values, p) {
    const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return null;
    return v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))];
}

/** Several different customers with no message within 15 minutes = likely a provider-wide problem. */
export function providerSuspicion(notArrivedClicks, windowMs = 15 * 60_000, minClients = 3) {
    const list = notArrivedClicks.map((c) => ({ t: Date.parse(c.clickAt), client: c.clientId || c.userId })).sort((a, b) => a.t - b.t);
    for (let i = 0; i < list.length; i++) {
        const set = new Set();
        for (let j = i; j < list.length && list[j].t - list[i].t <= windowMs; j++) set.add(list[j].client);
        if (set.size >= minClients) return true;
    }
    return false;
}

/** Customers that normally get codes but got none in the last 24 hours (evaluated Mon-Thu only). */
export function silentClients(clients, smsLogs, now = new Date()) {
    if (!['Mon', 'Tue', 'Wed', 'Thu'].includes(israelParts(now).weekday)) return [];
    const nowMs = now.getTime();
    const out = [];
    // One pass over the messages (not one per customer).
    const counts = new Map();
    for (const s of smsLogs) {
        const age = nowMs - Date.parse(s.created_at);
        const n = counts.get(s.user_id) || { before: 0, last24: 0 };
        if (age <= 24 * 3600_000) n.last24++;
        else if (age <= 14 * 24 * 3600_000) n.before++;
        counts.set(s.user_id, n);
    }
    for (const c of clients) {
        if (!c.user_id || (c.status && c.status !== 'active')) continue;
        const { before, last24 } = counts.get(c.user_id) || { before: 0, last24: 0 };
        if (before >= 10 && last24 === 0) out.push({ id: c.id, name: c.name, previous: before });
    }
    return out;
}

export function summarize({ events, smsLogs, now = Date.now() }) {
    const clicks = groupClicks(events);
    const tally = { ok: 0, late: 0, arrived_not_delivered: 0, not_arrived: 0, pending: 0, repeat: 0, abandoned: 0, arrived_after_left: 0 };
    const REPEAT_MS = 3 * 60_000;
    const deliveredByWho = clicks.filter((c) => c.delivered).map((c) => ({ who: c.deviceId || c.userId, t: Date.parse(c.clickAt) }));
    const rows = clicks.map((c) => {
        let kind = classifyClick(c, smsLogs, now);
        // A failed click right next to a successful click of the same person is a re-click, not a real failure.
        if ((kind === 'not_arrived' || kind === 'arrived_not_delivered' || kind === 'arrived_after_left') && deliveredByWho.some((d) => d.who === (c.deviceId || c.userId) && Math.abs(d.t - Date.parse(c.clickAt)) <= REPEAT_MS)) {
            kind = 'repeat';
        }
        tally[kind]++;
        return { ...c, kind };
    });
    const latencies = rows.filter((r) => r.latencyMs != null).map((r) => r.latencyMs);
    // Time from "the code reached our system" to "handed to the extension" (our own part of the delay).
    const lagMs = events.filter((e) => e.outcome === 'delivered' && e.sms_to_delivery_ms != null).map((e) => e.sms_to_delivery_ms);
    return {
        clicks: rows,
        parkedClicks: rows.filter((r) => r.parked > 0).length, // the click-queue rule moved a code to an earlier click
        abortedRequests: rows.reduce((n, r) => n + r.aborted, 0), // the browser left while the server was waiting
        deliveryLagMedianMs: percentile(lagMs, 50),
        deliveryLagP95Ms: percentile(lagMs, 95),
        tally,
        total: rows.length,
        delivered: tally.ok + tally.late,
        medianMs: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
    };
}
