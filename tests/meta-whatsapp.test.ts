import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { openDb } from "../server/db.js";
import { Crm } from "../server/crm.js";
import { seedIfEmpty } from "../server/seed.js";
import { createApp } from "../server/app.js";
import { localProvider } from "../server/agent.js";
import { channelStatus, parseMetaWebhook } from "../server/channels.js";

const EVO = { EVOLUTION_API_URL: "https://evo.test/", EVOLUTION_API_KEY: "k", EVOLUTION_INSTANCE: "demo", EVOLUTION_WEBHOOK_TOKEN: "tok" };
const META = { WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_ID: "123", META_VERIFY_TOKEN: "v", META_APP_SECRET: "s" };
let crm: Crm;
beforeEach(() => {
  crm = new Crm(openDb(":memory:"));
  seedIfEmpty(crm, Date.now(), { demoContacts: false });
});

const signed = (body: unknown) => {
  const raw = JSON.stringify(body);
  return { raw, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", "s").update(raw).digest("hex")}` } };
};
const echo = (id: string, to: string, text: string) => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "smb_message_echoes", value: { message_echoes: [{ from: "573000000000", to, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }] } }] }],
});

describe("WhatsApp through Meta's Cloud API", () => {
  it("WHATSAPP_PROVIDER=meta overrides Evolution", () => {
    expect(channelStatus({ ...EVO, ...META, WHATSAPP_PROVIDER: "meta" }).whatsapp.configured).toBe(true);
    expect(channelStatus({ ...EVO, WHATSAPP_PROVIDER: "meta" }).whatsapp.configured).toBe(false);
  });

  it("parses coexistence echoes as messages from the owner", () => {
    const [m] = parseMetaWebhook(echo("wamid.E1", "573001234567", "hola desde el cel"));
    expect(m).toMatchObject({ channel: "whatsapp", externalId: "573001234567", fromMe: true, text: "hola desde el cel", messageId: "wamid.E1" });
  });

  it("sends through Graph instead of Evolution and keeps the wamid", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: "wamid.OUT1" }] }), { status: 200 }));
    const app = createApp(crm, localProvider, "nonexistent", { env: { ...EVO, ...META, WHATSAPP_PROVIDER: "meta" }, fetchImpl: fetchSpy as unknown as typeof fetch });
    const created = await app.request("/api/contacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "John", phone: "3001234567", handler: "human" }) });
    const { contact } = (await created.json()) as { contact: { id: number } };
    await app.request(`/api/contacts/${contact.id}/reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "hola" }) });
    await new Promise((r) => setTimeout(r, 50));
    const calls = fetchSpy.mock.calls as unknown as [string, { body: string; headers: Record<string, string> }][];
    expect(calls[0]![0]).toBe("https://graph.facebook.com/v21.0/123/messages");
    expect(calls[0]![1].headers.Authorization).toBe("Bearer t");
    expect(JSON.parse(calls[0]![1].body)).toMatchObject({ messaging_product: "whatsapp", to: "573001234567", text: { body: "hola" } });
    const d = (await (await app.request(`/api/contacts/${contact.id}`)).json()) as { messages: { meta: { delivery?: { status: string }; external_id?: string } }[] };
    expect(d.messages.at(-1)!.meta.delivery?.status).toBe("sent");
    expect(d.messages.at(-1)!.meta.external_id).toBe("wamid.OUT1");
  });

  it("records a phone-typed echo once as a human message and does not deliver it", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}"));
    const app = createApp(crm, localProvider, "nonexistent", { env: { ...META, WHATSAPP_PROVIDER: "meta" }, fetchImpl: fetchSpy as unknown as typeof fetch });
    const body = echo("wamid.E2", "573009998877", "te escribo desde el celular");
    for (let i = 0; i < 2; i++) {
      const { raw, headers } = signed(body);
      expect((await app.request("/api/webhooks/meta", { method: "POST", headers, body: raw })).status).toBe(200);
    }
    await new Promise((r) => setTimeout(r, 50));
    const contact = crm.findByExternal("whatsapp", "573009998877")!;
    const d = (await (await app.request(`/api/contacts/${contact.id}`)).json()) as { messages: { sender: string; body: string }[] };
    const own = d.messages.filter((m) => m.body === "te escribo desde el celular");
    expect(own).toHaveLength(1);
    expect(own[0]!.sender).toBe("human");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
