// Supabase Edge Function "monitor". All the logic lives in monitoring/src (shared with the GitHub run).
// Deployed with JWT verification off (see ../../config.toml): src/edge.js checks MONITOR_SECRET itself.
import { createHandler } from '../../../src/edge.js';

declare const Deno: { env: { toObject(): Record<string, string> }; serve(handler: (r: Request) => Promise<Response>): void };
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

Deno.serve((request) =>
    createHandler({ env: Deno.env.toObject(), waitUntil: (p: Promise<unknown>) => EdgeRuntime.waitUntil(p) })(request)
);
