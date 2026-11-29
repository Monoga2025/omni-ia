import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../server/db.js";
import { Crm, type Message } from "../server/crm.js";
import { seedIfEmpty } from "../server/seed.js";
import { createApp } from "../server/app.js";
import { localProvider } from "../server/agent.js";
import { markReadAndType, parseMetaStatuses } from "../server/channels.js";
import { CARDS, MAX_CARDS_PER_CONVERSATION, pickCard } from "../server/cards.js";
import { humanizeText } from "../server/humanize.js";
import type { AiProvider } from "../server/agent.js";

const BASE = { WHATSAPP_PROVIDER: "meta", WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_ID: "123", META_VERIFY_TOKEN: "v", META_APP_SECRET: "s", PUBLIC_BASE_URL: "https://crm.test" };
let crm: Crm;
beforeEach(() => {
  crm = new Crm(openDb(":memory:"));
  seedIfEmpty(crm, Date.now(), { demoContacts: false });
});

const msg = (sender: Message["sender"], body: string, meta: Message["meta"] = {}): Message => ({ id: 1, contact_id: 1, sender, body, created_at: 1, meta });

describe("pickCard rules", () => {
  it("has four cards, none mentioning a price", () => {
    expect(CARDS.map((c) => c.key)).toEqual(["cartera", "numeros", "dias", "ruta"]);
    for (const c of CARDS) expect(c.caption).not.toMatch(/\$|precio|cuesta|\d{3}/i);
  });

  it("stays silent in the first reply unless the customer asks how it works", () => {
    expect(pickCard("me deben plata", [msg("customer", "me deben plata")])).toBeNull();
    expect(pickCard("cómo funciona esto", [msg("customer", "cómo funciona esto")])?.key).toBe("ruta");
  });

  it("prefers a concrete pain over the general question", () => {
    const h = [msg("customer", "hola"), msg("ai", "hola soy Lía")];
    expect(pickCard("me deben plata y quiero saber cómo funciona", h)?.key).toBe("cartera");
    expect(pickCard("no sé cuánto vendí este mes", h)?.key).toBe("numeros");
    expect(pickCard("y cuánto tiempo se demora", h)?.key).toBe("dias");
  });

  it("never repeats a card and stops at the per-conversation limit", () => {
    const h = [msg("ai", "hola"), msg("ai", "mira", { media: { type: "image", key: "cartera", url: "x" } })];
    expect(pickCard("me deben plata", h)).toBeNull();
    const full = [msg("ai", "hola"), ...CARDS.slice(0, MAX_CARDS_PER_CONVERSATION).map((c) => msg("ai", "x", { media: { type: "image", key: c.key, url: "x" } }))];
    expect(pickCard("cómo funciona", full)).toBeNull();
  });

  it("recognises selling on credit and being owed money as the cartera pain", () => {
    const h = [msg("ai", "hola")];
    expect(pickCard("tengo una ferretería, vendo a crédito y me están debiendo plata", h)?.key).toBe("cartera");
  });

  it("ignores messages without intent", () => {
    expect(pickCard("hola buenas tardes", [msg("ai", "hola")])).toBeNull();
  });
});

describe("cards through the Meta webhook", () => {
  const signed = (body: unknown) => {
    const raw = JSON.stringify(body);
    return { raw, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", "s").update(raw).digest("hex")}` } };
  };
  const inbound = (id: string, text: string) => ({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { contacts: [{ wa_id: "573001112233", profile: { name: "Ana" } }], messages: [{ from: "573001112233", id, type: "text", text: { body: text } }] } }] }],
  });
  const mk = (env: Record<string, string>) => {
    let n = 0;
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.OUT${++n}` }] }), { status: 200 }));
    const app = createApp(crm, localProvider, "nonexistent", { env, fetchImpl: fetchSpy as unknown as typeof fetch });
    const send = async (id: string, text: string) => {
      const { raw, headers } = signed(inbound(id, text));
      await app.request("/api/webhooks/meta", { method: "POST", headers, body: raw });
      await new Promise((r) => setTimeout(r, 80));
    };
    return { app, fetchSpy, send };
  };
  const bodies = (spy: ReturnType<typeof vi.fn>) =>
    (spy.mock.calls as unknown as [string, { body: string }][]).filter((c) => c[0].endsWith("/messages")).map((c) => JSON.parse(c[1].body) as Record<string, any>);
  const cardsOf = () => crm.messages(crm.findByExternal("whatsapp", "573001112233")!.id).filter((m) => (m.meta as any).media);

  it("sends the matching card as an image after the text, once", async () => {
    const { fetchSpy, send } = mk({ ...BASE, LIA_CARDS: "on" });
    await send("wamid.A1", "hola, cómo funciona esto?");
    expect(cardsOf().map((m) => (m.meta as any).media.key)).toEqual(["ruta"]);
    const images = bodies(fetchSpy).filter((b) => b.type === "image");
    expect(images).toHaveLength(1);
    expect(images[0]!.image.link).toBe("https://crm.test/media/lia/1-como-trabajamos.png");
    expect(images[0]!.image.caption).toMatch(/imagen|camino/);
    await send("wamid.A2", "me deben plata de varios clientes");
    await send("wamid.A3", "cómo funciona? explícame");
    expect(cardsOf().map((m) => (m.meta as any).media.key)).toEqual(["ruta", "cartera"]);
  });

  it("sends nothing when LIA_CARDS is off", async () => {
    const { fetchSpy, send } = mk({ ...BASE });
    await send("wamid.B1", "hola, cómo funciona esto?");
    expect(cardsOf()).toHaveLength(0);
    expect(bodies(fetchSpy).some((b) => b.type === "image")).toBe(false);
  });

  it("marks the message as read and shows the typing indicator", async () => {
    const { fetchSpy, send } = mk({ ...BASE });
    await send("wamid.C1", "hola");
    const read = bodies(fetchSpy).find((b) => b.status === "read");
    expect(read).toMatchObject({ message_id: "wamid.C1", typing_indicator: { type: "text" } });
  });

  it("records a failed delivery report on the message", async () => {
    const { app, send } = mk({ ...BASE, LIA_CARDS: "on" });
    await send("wamid.D1", "hola, cómo funciona esto?");
    const card = cardsOf()[0]!;
    const wamid = (card.meta as { external_id?: string }).external_id;
    expect(wamid).toMatch(/^wamid.OUT/);
    const report = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: wamid, status: "failed", errors: [{ code: 131053, title: "Media upload error" }] }] } }] }] };
    const { raw, headers } = signed(report);
    expect((await app.request("/api/webhooks/meta", { method: "POST", headers, body: raw })).status).toBe(200);
    const after = crm.messages(card.contact_id).find((m) => m.id === card.id)!;
    expect(after.meta.delivery).toMatchObject({ status: "failed" });
    expect((after.meta.delivery as { error?: string }).error).toContain("131053");
  });

  it("serves the card files publicly and refuses anything else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cards-"));
    writeFileSync(join(dir, "1-como-trabajamos.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const { app } = mk({ ...BASE, MEDIA_DIR: dir });
    const ok = await app.request("/media/lia/1-como-trabajamos.png");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect((await app.request("/media/lia/..%2Fomni.db")).status).toBe(404);
    expect((await app.request("/media/lia/missing.png")).status).toBe(404);
  });
});

describe("what the model sees", () => {
  it("never receives the card captions, so it cannot copy them into its own text", async () => {
    const seen: string[][] = [];
    const spy: AiProvider = { name: "spy", run: async (ctx) => { seen.push(ctx.history.map((m) => m.body)); return "hola, cuéntame más"; } };
    const app = createApp(crm, spy, "nonexistent", { env: { ...BASE, LIA_CARDS: "on" }, fetchImpl: (async () => new Response(JSON.stringify({ messages: [{ id: "w" }] }))) as unknown as typeof fetch });
    const post = async (id: string, text: string) => {
      const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { contacts: [{ wa_id: "573001112244", profile: { name: "Luis" } }], messages: [{ from: "573001112244", id, type: "text", text: { body: text } }] } }] }] });
      await app.request("/api/webhooks/meta", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", "s").update(raw).digest("hex") }, body: raw });
      await new Promise((r) => setTimeout(r, 80));
    };
    await post("w1", "cómo funciona esto?");
    await post("w2", "y cuánto tiempo se demora");
    expect(crm.messages(crm.findByExternal("whatsapp", "573001112244")!.id).some((m) => (m.meta as any).media)).toBe(true);
    for (const history of seen) expect(history.join(" ")).not.toMatch(/te lo resumo en una imagen/);
  });
});

describe("voice filters", () => {
  it("turns voseo into tuteo", () => {
    expect(humanizeText("¿seguís mirando cómo lo manejás hoy?", {})).toBe("¿sigues mirando cómo lo manejas hoy?");
  });
});

describe("channel helpers", () => {
  it("parses failed statuses with their error", () => {
    const body = { object: "whatsapp_business_account", entry: [{ changes: [{ value: { statuses: [{ id: "w1", status: "failed", errors: [{ code: 131053, title: "Media upload error" }] }, { id: "w2", status: "delivered" }] } }] }] };
    expect(parseMetaStatuses(body)).toEqual([{ id: "w1", status: "failed", error: "131053 Media upload error" }, { id: "w2", status: "delivered" }]);
  });

  it("does not call Meta for read receipts when Evolution is the provider", async () => {
    const spy = vi.fn();
    await markReadAndType({ WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_ID: "1" }, "w", spy as unknown as typeof fetch);
    expect(spy).not.toHaveBeenCalled();
  });
});
