import { GRAPH, type ChannelEnv } from "./channels.js";
import type { Contact, Crm } from "./crm.js";

/**
 * Instagram comment-to-DM: someone comments a keyword (default "MAPA") on a post or reel, Omni answers the
 * comment publicly, sends one private reply DM as Lía and records the person as an Instagram contact.
 * When they answer the DM it arrives as a normal Instagram message webhook and Lía continues from there.
 * Off unless IG_COMMENTS=on. The LLM never runs on the comment itself.
 */

export interface IgComment {
  /** The professional account that owns the media (entry.id). */
  accountId: string;
  commentId: string;
  text: string;
  fromId: string;
  username: string | undefined;
  mediaId: string | undefined;
  mediaType: string | undefined;
  parentId: string | undefined;
}

export const DEFAULT_KEYWORDS = "MAPA";
export const DEFAULT_PUBLIC_REPLY = "¡Listo! Te escribí por mensaje 👋";
// One short, warm message: Meta allows a single private reply until the person answers, so it ends with one easy question.
export const DEFAULT_DM =
  "¡Hola! 👋 Soy Lía, la IA de Daniel. Vi tu comentario 🙌 Cuéntame, ¿qué es lo que más se te enreda hoy: cobrar, los pedidos o saber cuánto vendiste?";

export const igCommentsEnabled = (env: ChannelEnv) => env.IG_COMMENTS === "on";

/** Comment notifications (`object: "instagram"`, `changes[].field === "comments"`). Self-comments are dropped. */
export function parseInstagramComments(body: unknown): IgComment[] {
  const out: IgComment[] = [];
  const b = body as { object?: string; entry?: any[] } | null;
  if (!b || b.object !== "instagram" || !Array.isArray(b.entry)) return out;
  for (const entry of b.entry) {
    const accountId = entry?.id != null ? String(entry.id) : "";
    for (const change of entry?.changes ?? []) {
      if (change?.field !== "comments") continue;
      const v = change?.value;
      if (!v?.id || typeof v.text !== "string" || !v.from?.id) continue;
      const fromId = String(v.from.id);
      if (accountId && fromId === accountId) continue; // the account's own comment (e.g. our public reply)
      out.push({
        accountId,
        commentId: String(v.id),
        text: v.text,
        fromId,
        username: typeof v.from.username === "string" && v.from.username ? v.from.username : undefined,
        mediaId: v.media?.id != null ? String(v.media.id) : undefined,
        mediaType: typeof v.media?.media_product_type === "string" ? v.media.media_product_type : undefined,
        parentId: v.parent_id != null ? String(v.parent_id) : undefined,
      });
    }
  }
  return out;
}

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const keywordsFromEnv = (env: ChannelEnv): string[] =>
  (env.IG_COMMENT_KEYWORDS ?? DEFAULT_KEYWORDS)
    .split(",")
    .map((k) => fold(k.trim()))
    .filter(Boolean);

/** The first keyword found as a whole word, case- and accent-insensitive ("Mapa!", "quiero el MAPA"), folded; else null. */
export function matchKeyword(text: string, keywords: string[]): string | null {
  const t = fold(text);
  for (const kw of keywords) {
    if (new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(kw)}(?![\\p{L}\\p{N}])`, "u").test(t)) return kw;
  }
  return null;
}

const graphError = async (res: Response): Promise<string> => {
  try {
    const j = (await res.json()) as { error?: { message?: string; code?: number } };
    return j.error?.message ? `${j.error.code ?? res.status} ${j.error.message}` : `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
};

type GraphResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: string };

async function graphPost(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<GraphResult> {
  try {
    const res = await fetchImpl(url, { method: "POST", ...init, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { ok: false, error: await graphError(res) };
    return { ok: true, data: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** Public answer under the comment. Graph documents `message` as a form/query parameter. */
export function publicReplyRequest(commentId: string, message: string, token: string): [string, RequestInit] {
  return [
    `${GRAPH}/${encodeURIComponent(commentId)}/replies`,
    { headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ message, access_token: token }).toString() },
  ];
}

/** Private reply: one DM per comment, within 7 days, addressed by comment id (Page token, Messenger Platform). */
export function privateReplyRequest(commentId: string, text: string, token: string): [string, RequestInit] {
  return [
    `${GRAPH}/me/messages?access_token=${encodeURIComponent(token)}`,
    { headers: { "content-type": "application/json" }, body: JSON.stringify({ recipient: { comment_id: commentId }, message: { text } }) },
  ];
}

export interface CommentOutcome {
  handled: boolean;
  reason?: "disabled" | "no_keyword" | "own_reply" | "duplicate";
  contactId?: number;
  keyword?: string;
  publicReply?: "sent" | "failed" | "not_configured";
  dm?: "sent" | "failed" | "not_configured" | "skipped";
}

const inflight = new Set<string>();

/** The commenter's contact: by external id, or by the comment user id kept in fields once the contact was re-keyed to the IGSID. */
function findCommenter(crm: Crm, fromId: string): Contact | undefined {
  const direct = crm.findByExternal("instagram", fromId);
  if (direct) return direct;
  const r = crm.db
    .prepare("SELECT id FROM contacts WHERE channel='instagram' AND json_extract(fields,'$.ig_comment_user_id')=? ORDER BY id LIMIT 1")
    .get(fromId) as { id: number } | undefined;
  return r ? crm.getContact(r.id) : undefined;
}

/** Handles one comment. Never throws: Graph errors are logged and stored on the message meta. */
export async function handleInstagramComment(crm: Crm, env: ChannelEnv, c: IgComment, fetchImpl: typeof fetch = fetch): Promise<CommentOutcome> {
  if (!igCommentsEnabled(env)) return { handled: false, reason: "disabled" };
  const publicText = (env.IG_COMMENT_PUBLIC_REPLY ?? DEFAULT_PUBLIC_REPLY).trim();
  // Our own public reply comes back as a comment; when entry.id did not catch it, the text does.
  if (c.text.trim() === publicText) return { handled: false, reason: "own_reply" };
  const keyword = matchKeyword(c.text, keywordsFromEnv(env));
  if (!keyword) return { handled: false, reason: "no_keyword" };

  const claim = `igc:${c.commentId}`;
  if (inflight.has(claim) || crm.hasExternalMessageId(claim)) return { handled: false, reason: "duplicate" };
  inflight.add(claim);
  try {
    const kwLabel = keyword.toUpperCase();
    const tag = `comento-${keyword}`;
    let contact: Contact | undefined = findCommenter(crm, c.fromId);
    if (!contact) {
      contact = crm.createContact({ name: c.username ? `@${c.username}` : "Cliente Instagram", channel: "instagram" });
      crm.setExternalId(contact.id, c.fromId);
    }
    const id = contact.id;
    // One opening DM per person: once one was delivered, or when a human owns the chat, only the public answer goes out.
    // Decided from history, not the tag, so a DM that failed (missing token or permission) is retried on the next comment.
    const alreadyDmd = crm
      .messages(contact.id)
      .some((m) => m.meta.source === "instagram_private_reply" && (m.meta.delivery as { status?: string } | undefined)?.status === "sent");
    const sendDm = !alreadyDmd && contact.handler === "ai";

    // Claim the comment first so a Meta retry cannot post a second public reply.
    crm.addMessage(id, "customer", `Comentó ${kwLabel} en un ${c.mediaType === "REELS" ? "reel" : "post de Instagram"}: "${c.text.slice(0, 500)}"`, {
      external_id: claim,
      source: "instagram_comment",
      comment_id: c.commentId,
      ...(c.mediaId ? { media_id: c.mediaId } : {}),
      ...(c.mediaType ? { media_product_type: c.mediaType } : {}),
      ...(c.parentId ? { parent_id: c.parentId } : {}),
    });
    crm.addTag(id, tag, "system");
    crm.setFields(id, { ig_comment_user_id: c.fromId, ...(c.username ? { ig_username: c.username } : {}) }, "system");

    const token = env.INSTAGRAM_PAGE_TOKEN;
    const outcome: CommentOutcome = { handled: true, contactId: id, keyword, publicReply: "not_configured", dm: sendDm ? "not_configured" : "skipped" };

    // a. Public reply under the comment.
    let publicError: string | undefined;
    if (token) {
      const r = await graphPost(fetchImpl, ...publicReplyRequest(c.commentId, publicText, token));
      outcome.publicReply = r.ok ? "sent" : "failed";
      if (!r.ok) {
        publicError = r.error;
        console.warn("[instagram] public comment reply failed", c.commentId, r.error);
      }
    }

    // b. Private reply DM, stored as Lía's message. deliver:false: the outbound hook must not send it a second time.
    if (sendDm) {
      // A keyword can have its own opener: IG_COMMENT_DM_WEB for "WEB"; otherwise the shared one.
      const dmText = (env as Record<string, string | undefined>)[`IG_COMMENT_DM_${kwLabel}`] ?? env.IG_COMMENT_DM ?? DEFAULT_DM;
      const msg = crm.addMessage(id, "ai", dmText, { source: "instagram_private_reply", comment_id: c.commentId }, { deliver: false });
      if (!token) {
        crm.updateMessageMeta(msg.id, { delivery: { status: "not_configured", at: Date.now(), error: "falta INSTAGRAM_PAGE_TOKEN" } });
      } else {
        const r = await graphPost(fetchImpl, ...privateReplyRequest(c.commentId, dmText, token));
        outcome.dm = r.ok ? "sent" : "failed";
        if (r.ok) {
          const igsid = typeof r.data.recipient_id === "string" && r.data.recipient_id ? r.data.recipient_id : undefined;
          const mid = typeof r.data.message_id === "string" ? r.data.message_id : undefined;
          crm.updateMessageMeta(msg.id, { ...(mid ? { external_id: mid } : {}), delivery: { status: "sent", at: Date.now() } });
          // The send response carries the Instagram-scoped id that DM webhooks use as sender.id: key the contact on it.
          if (igsid) {
            crm.setFields(id, { ig_igsid: igsid }, "system");
            if (igsid !== c.fromId && !crm.findByExternal("instagram", igsid)) crm.setExternalId(id, igsid);
          }
        } else {
          crm.updateMessageMeta(msg.id, { delivery: { status: "failed", at: Date.now(), error: r.error } });
          console.warn("[instagram] private reply failed", c.commentId, r.error);
        }
      }
    }

    crm.logEvent(
      id,
      "ig_comment_keyword",
      {
        keyword: kwLabel,
        comment_id: c.commentId,
        media_id: c.mediaId ?? null,
        media_product_type: c.mediaType ?? null,
        public_reply: outcome.publicReply,
        dm: outcome.dm,
        ...(publicError ? { public_reply_error: publicError } : {}),
      },
      "system",
    );
    return outcome;
  } catch (e) {
    console.error("[instagram] comment handling failed", c.commentId, (e as Error).message);
    return { handled: false };
  } finally {
    inflight.delete(claim);
  }
}
