import { serve } from "@hono/node-server";
import { openDb } from "./db.js";
import { Crm } from "./crm.js";
import { makeProvider } from "./agent.js";
import { createApp } from "./app.js";
import { seedIfEmpty } from "./seed.js";
import { ensureContadoresFunnel } from "./funnels.js";
import { humanPace, instantPace } from "./humanize.js";
import { bufferStoreFromEnv, bufferWindowFromEnv } from "./inbound-buffer.js";

const port = Number(process.env.PORT ?? 3000);
const crm = new Crm(openDb(process.env.DB_PATH ?? "data/omni.db"));
// SEED_DEMO_CONTACTS=false seeds stages and rules only, so production never shows fake contacts.
if (seedIfEmpty(crm, Date.now(), { demoContacts: process.env.SEED_DEMO_CONTACTS !== "false" })) console.log("Seeded demo data");

// The old accountants funnel (D1/D2/D3) is off unless CONTADORES_FUNNEL=on: Loovo stopped selling it in Nov 2026.
if (process.env.CONTADORES_FUNNEL === "on") ensureContadoresFunnel(crm);

const provider = makeProvider();
if (!process.env.ADMIN_PASSWORD) console.warn("WARNING: ADMIN_PASSWORD is not set; the panel is open to anyone who can reach this address.");
if (provider.name === "local-engine") console.warn("WARNING: no AI key configured; using the local rule engine (demo quality).");
if (process.env.WHATSAPP_TOKEN && !process.env.META_APP_SECRET) console.warn("WARNING: META_APP_SECRET is not set; Meta webhooks are not signature-checked.");
// HUMAN_PACE: "off" answers instantly (demos/tests), "fast" halves the delays, anything else ("normal") is human timing.
const pace = process.env.HUMAN_PACE === "off" ? instantPace : humanPace(process.env.HUMAN_PACE === "fast" ? 2 : 1);
// INBOUND_BUFFER_MS: quiet time before Lía answers a burst of short messages in one turn (0 = answer each one).
const inboundBufferMs = bufferWindowFromEnv(process.env);
const buffer = inboundBufferMs ? await bufferStoreFromEnv(process.env) : null;
serve({ fetch: createApp(crm, provider, undefined, { pace, inboundBufferMs, bufferStore: buffer?.store }).fetch, port }, () => {
  console.log(`Omni Sales CRM on http://localhost:${port} (AI: ${provider.name}; inbound buffer: ${inboundBufferMs ? `${inboundBufferMs} ms, ${buffer!.kind}` : "off"})`);
});
