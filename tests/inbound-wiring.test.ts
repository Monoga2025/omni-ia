import { beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { openDb } from "../server/db.js";
import { Crm } from "../server/crm.js";
import { seedIfEmpty } from "../server/seed.js";
import { createApp } from "../server/app.js";
import type { AgentContext, AiProvider } from "../server/agent.js";
import { FailOpenStore, bufferWindowFromEnv, bufferStoreFromEnv, createInboundBuffer, type BufferStore } from "../server/inbound-buffer.js";

const ENV = { WHATSAPP_PROVIDER: "meta", WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_ID: "123", META_APP_SECRET: "s" };
const PHONE = "573001112299";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let crm: Crm;
beforeEach(() => {
  crm = new Crm(openDb(":memory:"));
  seedIfEmpty(crm, Date.now(), { demoContacts: false });
});

/** A provider that records every turn and how many run at once. */
const spyProvider = (delayMs = 0) => {
  const turns: string[][] = [];
  let running = 0;
  let maxConcurrent = 0;
  const p: AiProvider = {
    name: "spy",
    run: async (ctx: AgentContext) => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      turns.push(ctx.history.map((m) => `${m.sender}:${m.body}`));
      if (delayMs) await sleep(delayMs);
      running--;
      return `respuesta ${turns.length}`;
    },
  };
  return { p, turns, max: () => maxConcurrent };
};

const mkApp = (provider: AiProvider, inboundBufferMs?: number) =>
  createApp(crm, provider, "nonexistent", {
    env: ENV,
    inboundBufferMs,
    fetchImpl: (async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out${Math.random()}` }] }))) as unknown as typeof fetch,
  });

let seq = 0;
const send = async (app: ReturnType<typeof createApp>, text: string) => {
  const id = `wamid.in${++seq}`;
  const raw = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ value: { contacts: [{ wa_id: PHONE, profile: { name: "Ana" } }], messages: [{ from: PHONE, id, type: "text", text: { body: text } }] } }] }],
  });
  const res = await app.request("/api/webhooks/meta", {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", "s").update(raw).digest("hex") },
    body: raw,
  });
  expect(res.status).toBe(200);
  await sleep(5); // let the background webhook task store the message
};
const settle = async (ms: number) => {
  await sleep(ms);
  await crm.drain();
};
const contactMsgs = () => crm.messages(crm.findByExternal("whatsapp", PHONE)!.id);

describe("inbound buffer wired into the Meta webhook", () => {
  it("three quick messages are stored at once and answered by ONE AI turn that sees all of them", async () => {
    const spy = spyProvider();
    const app = mkApp(spy.p, 60);
    await send(app, "hola");
    await send(app, "una pregunta");
    await send(app, "cuánto cuesta?");
    // the inbox already shows the three messages, nothing answered yet
    expect(contactMsgs().map((m) => m.sender)).toEqual(["customer", "customer", "customer"]);
    expect(spy.turns).toHaveLength(0);
    await settle(150);
    expect(spy.turns).toHaveLength(1);
    expect(spy.turns[0]!.filter((l) => l.startsWith("customer:"))).toEqual(["customer:hola", "customer:una pregunta", "customer:cuánto cuesta?"]);
    expect(contactMsgs().filter((m) => m.sender === "ai").map((m) => m.body)).toEqual(["respuesta 1"]);
  });

  it("messages separated by more than the window get two turns", async () => {
    const spy = spyProvider();
    const app = mkApp(spy.p, 40);
    await send(app, "hola");
    await settle(120);
    await send(app, "otra cosa");
    await settle(120);
    expect(spy.turns).toHaveLength(2);
    expect(contactMsgs().map((m) => m.sender)).toEqual(["customer", "ai", "customer", "ai"]);
  });

  it("a message that arrives while Lía is typing never overlaps: one turn at a time, and it is answered last", async () => {
    const spy = spyProvider(150);
    const app = mkApp(spy.p, 30);
    await send(app, "hola");
    await sleep(60); // first turn is now running (window 30 ms + model 150 ms)
    await send(app, "y hacen envíos?");
    await settle(500);
    expect(spy.max()).toBe(1);
    expect(spy.turns).toHaveLength(2);
    // the second turn sees the late message after Lía's first reply, so it answers it instead of repeating
    expect(spy.turns[1]!.slice(-2)).toEqual(["ai:respuesta 1", "customer:y hacen envíos?"]);
    expect(contactMsgs().filter((m) => m.sender === "ai").map((m) => m.body)).toEqual(["respuesta 1", "respuesta 2"]);
  });

  it("buffer off (default 0) keeps the current behavior: one turn per message", async () => {
    const spy = spyProvider();
    const app = mkApp(spy.p);
    await send(app, "hola");
    await send(app, "una pregunta");
    await send(app, "cuánto cuesta?");
    await settle(30);
    expect(spy.turns).toHaveLength(3);
  });

  it("a human-owned chat is stored but never answered after the window", async () => {
    const spy = spyProvider();
    const app = mkApp(spy.p, 30);
    await send(app, "hola");
    crm.patchContact(crm.findByExternal("whatsapp", PHONE)!.id, { handler: "human" });
    await send(app, "¿hay alguien?");
    await settle(100);
    expect(spy.turns).toHaveLength(0);
    expect(contactMsgs().map((m) => m.sender)).toEqual(["customer", "customer"]);
  });
});

describe("inbound buffer configuration", () => {
  it("INBOUND_BUFFER_MS defaults to 6 s, 0/off disables it and it is capped", () => {
    expect(bufferWindowFromEnv({})).toBe(6000);
    expect(bufferWindowFromEnv({ INBOUND_BUFFER_MS: "0" })).toBe(0);
    expect(bufferWindowFromEnv({ INBOUND_BUFFER_MS: "off" })).toBe(0);
    expect(bufferWindowFromEnv({ INBOUND_BUFFER_MS: "4500" })).toBe(4500);
    expect(bufferWindowFromEnv({ INBOUND_BUFFER_MS: "999999" })).toBe(60_000);
    expect(bufferWindowFromEnv({ INBOUND_BUFFER_MS: "6000ms" })).toBe(6000); // a typo must not switch the anti-flood off
  });

  it("uses memory without REDIS_URL, and falls back to memory when redis cannot be loaded", async () => {
    expect((await bufferStoreFromEnv({})).kind).toBe("memory");
    expect((await bufferStoreFromEnv({ REDIS_URL: "redis://127.0.0.1:1" })).kind).toBe("memory");
  });
});

describe("fail-open buffer store", () => {
  it("a broken store still fires the flush, so the customer is answered", async () => {
    const broken: BufferStore = { append: async () => { throw new Error("redis down"); }, drain: async () => { throw new Error("redis down"); } };
    const flushed: string[] = [];
    const buf = createInboundBuffer({ store: new FailOpenStore(broken, 50), windowMs: 20, onFlush: (k) => void flushed.push(k) });
    await buf.add("7", "hola");
    await sleep(80);
    expect(flushed).toEqual(["7"]);
  });
});

describe("phone reply inside the window", () => {
  it("when a person answers from the phone before the window closes, Lía does not answer the same message", async () => {
    const spy = spyProvider();
    const app = mkApp(spy.p, 40);
    await send(app, "hola");
    await settle(100); // turn 1
    await send(app, "¿y el precio?");
    const id = crm.findByExternal("whatsapp", PHONE)!.id;
    crm.addMessage(id, "human", "te llamo ahora", {}, { deliver: false }); // Daniel from the phone (coexistence echo)
    await settle(100);
    expect(spy.turns).toHaveLength(1);
  });
});
