import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { openDb } from "../server/db.js";
import { Crm } from "../server/crm.js";
import { seedIfEmpty } from "../server/seed.js";
import { createApp } from "../server/app.js";
import { localProvider } from "../server/agent.js";
import { GRAPH } from "../server/channels.js";
import {
  DEFAULT_DM,
  DEFAULT_PUBLIC_REPLY,
  handleInstagramComment,
  keywordsFromEnv,
  matchKeyword,
  parseInstagramComments,
} from "../server/instagram-comments.js";

const ACCOUNT = "17841400000000001";
const ENV = { IG_COMMENTS: "on", INSTAGRAM_PAGE_TOKEN: "pt", META_APP_SECRET: "s" };

let crm: Crm;
beforeEach(() => {
  crm = new Crm(openDb(":memory:"));
  seedIfEmpty(crm, Date.now(), { demoContacts: false });
});

const comment = (id: string, text: string, from = { id: "9001", username: "dueña.pyme" }, entryId = ACCOUNT) => ({
  object: "instagram",
  entry: [{ id: entryId, time: Date.now(), changes: [{ field: "comments", value: { id, text, from, media: { id: "m1", media_product_type: "REELS" } } }] }],
});
const dm = (mid: string, sender: string, text: string) => ({
  object: "instagram",
  entry: [{ id: ACCOUNT, time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: ACCOUNT }, timestamp: Date.now(), message: { mid, text } }] }],
});
const signed = (body: unknown) => {
  const raw = JSON.stringify(body);
  return { raw, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", "s").update(raw).digest("hex")}` } };
};
const graphOk = (recipientId = "IGSID-1") =>
  vi.fn(async (url: string) =>
    new Response(JSON.stringify(String(url).includes("/replies") ? { id: "reply-1" } : { recipient_id: recipientId, message_id: "mid.PR1" }), { status: 200 }),
  );
type Call = [string, { body: string; headers: Record<string, string> }];
const calls = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls as unknown as Call[];
const post = async (app: ReturnType<typeof createApp>, body: unknown) => {
  const { raw, headers } = signed(body);
  const res = await app.request("/api/webhooks/meta", { method: "POST", headers, body: raw });
  await crm.drain();
  return res;
};
const igContacts = () => crm.listContacts().filter((c) => c.channel === "instagram");

describe("keyword match", () => {
  const kws = keywordsFromEnv({});
  it.each(["mapa", "Mapa!", "quiero el MAPA", "MÁPA por favor", "mapa🙌", "¿el mapa?"])("matches %s", (t) => {
    expect(matchKeyword(t, kws)).toBe("mapa");
  });
  it.each(["mapas", "elmapa", "mapamundi", "qué buen video", ""])("does not match %s", (t) => {
    expect(matchKeyword(t, kws)).toBeNull();
  });
  it("reads a comma list from IG_COMMENT_KEYWORDS", () => {
    const list = keywordsFromEnv({ IG_COMMENT_KEYWORDS: "Mapa, Diagnóstico" });
    expect(list).toEqual(["mapa", "diagnostico"]);
    expect(matchKeyword("Quiero el diagnostico", list)).toBe("diagnostico");
  });
});

describe("parseInstagramComments", () => {
  it("reads comment changes and drops the account's own comments", () => {
    expect(parseInstagramComments(comment("c1", "MAPA"))).toMatchObject([
      { accountId: ACCOUNT, commentId: "c1", text: "MAPA", fromId: "9001", username: "dueña.pyme", mediaId: "m1", mediaType: "REELS" },
    ]);
    expect(parseInstagramComments(comment("c2", "MAPA", { id: ACCOUNT, username: "monoga.ia" }))).toEqual([]);
  });
  it("ignores DMs and other objects", () => {
    expect(parseInstagramComments(dm("mid.1", "9001", "MAPA"))).toEqual([]);
    expect(parseInstagramComments({ object: "page", entry: comment("c3", "MAPA").entry })).toEqual([]);
  });
});

describe("Instagram comment-to-DM", () => {
  it("answers publicly, sends one private reply, and records the contact with tag, messages and event", async () => {
    const spy = graphOk("9001");
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    expect((await post(app, comment("c10", "Quiero el Mapa!"))).status).toBe(200);

    const cs = calls(spy);
    expect(cs).toHaveLength(2); // no second send through the outbound hook
    expect(cs[0]![0]).toBe(`${GRAPH}/c10/replies`);
    const form = new URLSearchParams(cs[0]![1].body);
    expect(form.get("message")).toBe(DEFAULT_PUBLIC_REPLY);
    expect(form.get("access_token")).toBe("pt");
    expect(cs[1]![0]).toBe(`${GRAPH}/me/messages?access_token=pt`);
    expect(JSON.parse(cs[1]![1].body)).toEqual({ recipient: { comment_id: "c10" }, message: { text: DEFAULT_DM } });

    const [c] = igContacts();
    expect(c).toMatchObject({ name: "@dueña.pyme", channel: "instagram", handler: "ai" });
    expect(c!.tags).toContain("comento-mapa");
    expect(c!.fields).toMatchObject({ ig_username: "dueña.pyme", ig_comment_user_id: "9001", ig_igsid: "9001" });
    expect(crm.getExternalId(c!.id)).toBe("9001");
    const msgs = crm.messages(c!.id);
    expect(msgs.map((m) => m.sender)).toEqual(["customer", "ai"]);
    expect(msgs[0]!.body).toContain("Comentó MAPA en un reel");
    expect(msgs[1]!.body).toBe(DEFAULT_DM);
    // Short and warm: says she is an AI, uses tú, and ends with exactly one easy question.
    expect(msgs[1]!.body).toMatch(/\bIA\b/);
    expect(msgs[1]!.body.length).toBeLessThan(200);
    expect(msgs[1]!.body.match(/\?/g)).toHaveLength(1);
    expect(msgs[1]!.body.trim().endsWith("?")).toBe(true);
    expect(msgs[1]!.body).not.toMatch(/\busted\b/i);
    expect(msgs[1]!.meta).toMatchObject({ external_id: "mid.PR1", delivery: { status: "sent" } });
    const ev = crm.events(c!.id).find((e) => e.type === "ig_comment_keyword");
    expect(ev?.data).toMatchObject({ keyword: "MAPA", comment_id: "c10", public_reply: "sent", dm: "sent" });
  });

  it("keys the contact on the IGSID returned by the private reply, so the DM answer reaches the same contact and Lía", async () => {
    const spy = graphOk("IGSID-77");
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    await post(app, comment("c11", "mapa"));
    const [c] = igContacts();
    expect(crm.getExternalId(c!.id)).toBe("IGSID-77");
    expect(c!.fields.ig_comment_user_id).toBe("9001");

    await post(app, dm("mid.IN1", "IGSID-77", "Un cliente que ya había pagado"));
    expect(igContacts()).toHaveLength(1);
    const msgs = crm.messages(c!.id);
    expect(msgs.some((m) => m.sender === "customer" && m.body === "Un cliente que ya había pagado")).toBe(true);
    expect(msgs.at(-1)!.sender).toBe("ai"); // Lía answered the DM
    // ...and her answer goes out as a normal Instagram DM to the IGSID.
    const last = calls(spy).at(-1)!;
    expect(last[0]).toBe(`${GRAPH}/me/messages?access_token=pt`);
    expect(JSON.parse(last[1].body).recipient).toEqual({ id: "IGSID-77" });
  });

  it("does nothing when the comment has no keyword", async () => {
    const spy = graphOk();
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    await post(app, comment("c12", "qué buen video"));
    expect(spy).not.toHaveBeenCalled();
    expect(igContacts()).toHaveLength(0);
  });

  it("ignores the account's own comment and its own public reply text", async () => {
    const spy = graphOk();
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    await post(app, comment("c13", "Comenta MAPA y te escribo", { id: ACCOUNT, username: "monoga.ia" }));
    await post(app, comment("c14", DEFAULT_PUBLIC_REPLY, { id: "other", username: "x" }, "unknown"));
    expect(spy).not.toHaveBeenCalled();
    expect(igContacts()).toHaveLength(0);
  });

  it("processes a retried comment only once", async () => {
    const spy = graphOk();
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    await post(app, comment("c15", "MAPA"));
    await post(app, comment("c15", "MAPA"));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(crm.messages(igContacts()[0]!.id)).toHaveLength(2);
  });

  it("a repeat commenter gets the public reply but no second DM", async () => {
    const spy = graphOk("9001");
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    await post(app, comment("c16", "MAPA"));
    await post(app, comment("c17", "mapa otra vez"));
    const urls = calls(spy).map((c) => c[0]);
    expect(urls.filter((u) => u.includes("/replies"))).toHaveLength(2);
    expect(urls.filter((u) => u.includes("/me/messages"))).toHaveLength(1);
    expect(igContacts()).toHaveLength(1);
  });

  it("a repeat commenter is found after the contact was re-keyed to the IGSID", async () => {
    const spy = graphOk("IGSID-77");
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    await post(app, comment("c30", "MAPA"));
    await post(app, comment("c31", "MAPA"));
    expect(igContacts()).toHaveLength(1);
    expect(calls(spy).filter((c) => c[0].includes("/me/messages"))).toHaveLength(1);
  });

  it("a failed DM is retried on the person's next comment", async () => {
    const fail = vi.fn(async () => new Response(JSON.stringify({ error: { message: "missing permission", code: 200 } }), { status: 403 }));
    const app1 = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: fail as unknown as typeof fetch });
    await post(app1, comment("c32", "MAPA"));
    const ok = graphOk("9001");
    const app2 = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: ok as unknown as typeof fetch });
    await post(app2, comment("c33", "mapa"));
    expect(calls(ok).filter((c) => c[0].includes("/me/messages"))).toHaveLength(1);
    expect(igContacts()).toHaveLength(1);
  });

  it("flag off: no Graph calls and no contact", async () => {
    const spy = graphOk();
    const app = createApp(crm, localProvider, "nonexistent", { env: { ...ENV, IG_COMMENTS: "off" }, fetchImpl: spy as unknown as typeof fetch });
    expect((await post(app, comment("c18", "MAPA"))).status).toBe(200);
    const app2 = createApp(crm, localProvider, "nonexistent", { env: { INSTAGRAM_PAGE_TOKEN: "pt", META_APP_SECRET: "s" }, fetchImpl: spy as unknown as typeof fetch });
    expect((await post(app2, comment("c19", "MAPA"))).status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(igContacts()).toHaveLength(0);
  });

  it("uses custom texts from env", async () => {
    const spy = graphOk();
    const env = { ...ENV, IG_COMMENT_PUBLIC_REPLY: "Va por DM", IG_COMMENT_DM: "Hola, soy Lía (IA). ¿Arrancamos?" };
    await handleInstagramComment(crm, env, parseInstagramComments(comment("c20", "MAPA"))[0]!, spy as unknown as typeof fetch);
    const cs = calls(spy);
    expect(new URLSearchParams(cs[0]![1].body).get("message")).toBe("Va por DM");
    expect(JSON.parse(cs[1]![1].body).message.text).toBe("Hola, soy Lía (IA). ¿Arrancamos?");
  });

  it("Graph failures never throw, the webhook still answers 200 and the error is stored", async () => {
    const spy = vi.fn(async () => new Response(JSON.stringify({ error: { message: "(#10) outside of allowed window", code: 10 } }), { status: 400 }));
    const app = createApp(crm, localProvider, "nonexistent", { env: ENV, fetchImpl: spy as unknown as typeof fetch });
    expect((await post(app, comment("c21", "MAPA"))).status).toBe(200);
    const [c] = igContacts();
    const ai = crm.messages(c!.id).find((m) => m.sender === "ai")!;
    expect(ai.meta).toMatchObject({ delivery: { status: "failed", error: "10 (#10) outside of allowed window" } });
    expect(crm.events(c!.id).find((e) => e.type === "ig_comment_keyword")?.data).toMatchObject({ public_reply: "failed", dm: "failed" });
    expect(crm.getExternalId(c!.id)).toBe("9001"); // falls back to the comment's from.id

    const boom = vi.fn(async () => {
      throw new Error("network down");
    });
    const out = await handleInstagramComment(crm, ENV, parseInstagramComments(comment("c22", "MAPA", { id: "9002", username: "otra" }))[0]!, boom as unknown as typeof fetch);
    expect(out).toMatchObject({ handled: true, publicReply: "failed", dm: "failed" });
  });

  it("without INSTAGRAM_PAGE_TOKEN it records the lead and marks the DM as not configured", async () => {
    const spy = graphOk();
    const out = await handleInstagramComment(crm, { IG_COMMENTS: "on" }, parseInstagramComments(comment("c23", "MAPA"))[0]!, spy as unknown as typeof fetch);
    expect(spy).not.toHaveBeenCalled();
    expect(out).toMatchObject({ handled: true, publicReply: "not_configured", dm: "not_configured" });
    const ai = crm.messages(out.contactId!).find((m) => m.sender === "ai")!;
    expect(ai.meta).toMatchObject({ delivery: { status: "not_configured" } });
  });
});
