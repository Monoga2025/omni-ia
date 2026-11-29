import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../server/db.js";
import { Crm } from "../server/crm.js";
import { seedIfEmpty } from "../server/seed.js";
import { createApp } from "../server/app.js";
import { localProvider } from "../server/agent.js";
import { channelStatus } from "../server/channels.js";

const ENV = { EVOLUTION_API_URL: "https://evo.test/", EVOLUTION_API_KEY: "k", EVOLUTION_INSTANCE: "demo", EVOLUTION_WEBHOOK_TOKEN: "tok" };
let crm: Crm;
beforeEach(() => {
  crm = new Crm(openDb(":memory:"));
  seedIfEmpty(crm, Date.now(), { demoContacts: false });
});

const mkApp = (fetchImpl: typeof fetch) => createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl });
const json = (app: ReturnType<typeof mkApp>, method: string, url: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(url, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("WhatsApp through Evolution", () => {
  it("reports WhatsApp as configured when Evolution is set", () => {
    expect(channelStatus(ENV).whatsapp.configured).toBe(true);
    expect(channelStatus({}).whatsapp.configured).toBe(false);
  });

  it("creates a contact with its WhatsApp identity and sends the reply through Evolution", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ key: { id: "EVO1" } }), { status: 201 }));
    const app = mkApp(fetchSpy as unknown as typeof fetch);
    const created = await json(app, "POST", "/api/contacts", { name: "John", company: "Loovo", phone: "300 123 4567", handler: "human" });
    expect(created.status).toBe(201);
    const { contact } = (await created.json()) as { contact: { id: number; handler: string } };
    expect(contact.handler).toBe("human");
    expect(crm.getExternalId(contact.id)).toBe("573001234567");

    const reply = await json(app, "POST", `/api/contacts/${contact.id}/reply`, { body: "hola" });
    expect(reply.status).toBe(201);
    await new Promise((r) => setTimeout(r, 50));
    const calls = fetchSpy.mock.calls as unknown as [string, { body: string; headers: Record<string, string> }][];
    expect(calls[0]![0]).toBe("https://evo.test/message/sendText/demo");
    expect(calls[0]![1].headers.apikey).toBe("k");
    expect(JSON.parse(calls[0]![1].body)).toEqual({ number: "573001234567", text: "hola" });
    const sent = (await (await app.request(`/api/contacts/${contact.id}`)).json()) as { messages: { meta: { delivery?: { status: string }; external_id?: string } }[] };
    expect(sent.messages.at(-1)!.meta.delivery?.status).toBe("sent");
    expect(sent.messages.at(-1)!.meta.external_id).toBe("EVO1");
  });

  it("marks the message as failed when Evolution rejects it", async () => {
    const app = mkApp((async () => new Response(JSON.stringify({ error: "boom" }), { status: 400 })) as unknown as typeof fetch);
    const { contact } = (await (await json(app, "POST", "/api/contacts", { name: "Ana", phone: "3001234567", handler: "human" })).json()) as { contact: { id: number } };
    await json(app, "POST", `/api/contacts/${contact.id}/reply`, { body: "hola" });
    await new Promise((r) => setTimeout(r, 50));
    const d = (await (await app.request(`/api/contacts/${contact.id}`)).json()) as { messages: { meta: { delivery?: { status: string } } }[] };
    expect(d.messages.at(-1)!.meta.delivery?.status).toBe("failed");
  });

  it("rejects a bad phone and a duplicate number", async () => {
    const app = mkApp((async () => new Response("{}")) as unknown as typeof fetch);
    expect((await json(app, "POST", "/api/contacts", { name: "x", phone: "12" })).status).toBe(400);
    expect((await json(app, "POST", "/api/contacts", { name: "A", phone: "3001234567" })).status).toBe(201);
    expect((await json(app, "POST", "/api/contacts", { name: "B", phone: "573001234567" })).status).toBe(400);
  });

  it("does not record the fromMe echo of a message sent from the CRM", async () => {
    const app = mkApp((async () => new Response(JSON.stringify({ key: { id: "EVO2" } }), { status: 201 })) as unknown as typeof fetch);
    const { contact } = (await (await json(app, "POST", "/api/contacts", { name: "John", phone: "3001234567", handler: "human" })).json()) as { contact: { id: number } };
    await json(app, "POST", `/api/contacts/${contact.id}/reply`, { body: "hola" });
    await new Promise((r) => setTimeout(r, 50));
    const echo = { event: "messages.upsert", instance: "demo", data: { key: { remoteJid: "573001234567@s.whatsapp.net", fromMe: true, id: "EVO2" }, message: { conversation: "hola" }, messageTimestamp: Math.floor(Date.now() / 1000) } };
    await json(app, "POST", "/api/webhooks/evolution", echo, { "x-webhook-token": "tok" });
    const d = (await (await app.request(`/api/contacts/${contact.id}`)).json()) as { messages: { sender: string; body: string }[] };
    expect(d.messages.filter((m) => m.sender === "human" && m.body === "hola")).toHaveLength(1);
  });

  const inbound = (id: string, text: string) => ({
    event: "messages.upsert", instance: "demo",
    data: { key: { remoteJid: "573001234567@s.whatsapp.net", fromMe: false, id }, pushName: "Ana", message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) },
  });

  it("Lía answers a customer who writes to a contact she owns, and the reply goes out through Evolution", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ key: { id: "EVOA" } }), { status: 201 }));
    const app = mkApp(fetchSpy as unknown as typeof fetch);
    await json(app, "POST", "/api/contacts", { name: "Ana", phone: "3001234567", handler: "ai" });
    await json(app, "POST", "/api/webhooks/evolution", inbound("IN1", "Hola, ¿qué hacen?"), { "x-webhook-token": "tok" });
    await new Promise((r) => setTimeout(r, 600));
    const list = (await (await app.request("/api/contacts")).json()) as { id: number }[];
    const d = (await (await app.request(`/api/contacts/${list[0]!.id}`)).json()) as { messages: { sender: string }[] };
    expect(d.messages.some((m) => m.sender === "customer")).toBe(true);
    expect(d.messages.some((m) => m.sender === "ai")).toBe(true);
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0);
  });

  it("stays silent when a person owns the contact, but still records what the customer writes", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 201 }));
    const app = mkApp(fetchSpy as unknown as typeof fetch);
    await json(app, "POST", "/api/contacts", { name: "Ana", phone: "3001234567", handler: "human" });
    await json(app, "POST", "/api/webhooks/evolution", inbound("IN2", "Hola"), { "x-webhook-token": "tok" });
    await new Promise((r) => setTimeout(r, 400));
    const list = (await (await app.request("/api/contacts")).json()) as { id: number }[];
    const d = (await (await app.request(`/api/contacts/${list[0]!.id}`)).json()) as { messages: { sender: string }[] };
    expect(d.messages.map((m) => m.sender)).toEqual(["customer"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
