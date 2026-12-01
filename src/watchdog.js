// The GitHub run is a second pair of eyes: it notices when the Supabase monitor stopped.
// GitHub itself runs hours apart, so this is a backup and not an immediate alarm.
export const STALE_MS = 20 * 60_000;

export function watchdogProblem(state, nowMs) {
    if (!state?.heartbeat) return 'לא ניתן לקרוא מתי רץ לאחרונה (ייתכן שבסיס הנתונים לא זמין)';
    const minutes = Math.round((nowMs - state.heartbeat) / 60_000);
    return nowMs - state.heartbeat > STALE_MS ? `לא רץ כבר ${minutes} דקות` : null;
}
