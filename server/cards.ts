import type { Message } from "./crm.js";

/**
 * Pre-rendered Loovo cards that Lía can send on WhatsApp (PNG files in the media folder, built from marca/lia-tarjetas).
 * The choice is made here with plain rules, not by the model: each card goes out once, at most two per conversation, and never
 * before the customer showed the matching intent. No card carries prices; every figure in them is labelled as an example.
 */
export interface Card {
  key: string;
  file: string;
  /** What the customer said that makes this card useful. */
  intent: RegExp;
  /** Caption in Lía's voice, short. */
  caption: string;
}

// Order matters: a concrete pain wins over a general question.
export const CARDS: Card[] = [
  {
    key: "cartera",
    file: "3-cartera-al-dia.png",
    intent: /cartera|cobr(ar|o|an|anza|arles|arme)|me deben|debiendo|a cr[eé]dito|cr[eé]ditos|fiar\b|qui[eé]n me debe|deudor|moros|atrasad|fiado|plata que me deben|no me pagan|pagan tarde/i,
    caption: "mira cómo queda la cartera cuando está al día. los nombres y cifras son de ejemplo, claro",
  },
  {
    key: "numeros",
    file: "2-tu-lunes-en-5-numeros.png",
    intent: /cu[aá]nto (vend|compr|gan)|no s[eé] cu[aá]nto|ventas|compras|margen|reportes?|informes?|excel|cuaderno|n[uú]meros|tablero|indicadores|dashboard|caja|tres archivos/i,
    caption: "así se ve tu semana en 5 números. cifras de ejemplo, no son de un cliente",
  },
  {
    key: "dias",
    file: "4-tus-7-dias.png",
    intent: /cu[aá]nto (se )?(demora|tarda|toma|dura)|cu[aá]nto tiempo|en cu[aá]nto tiempo|plazo|7 d[ií]as|siete d[ií]as|una semana|d[oó]nde empiezo|c[oó]mo empezamos/i,
    caption: "así se ve la semana, día por día",
  },
  {
    key: "ruta",
    file: "1-como-trabajamos.png",
    intent: /c[oó]mo funciona|c[oó]mo (lo )?hacen|c[oó]mo trabajan|qu[eé] (hacen|ofrecen|es loovo|venden)|en qu[eé] consiste|m[aá]s informaci[oó]n|info\b|me interesa|cu[eé]ntame|expl[ií]came|el m[eé]todo|d[ií]a 2/i,
    caption: "te lo resumo en una imagen, así se ve el camino",
  },
];

export interface CardsConfig {
  /** `LIA_CARDS=on`. Off by default so a new card never reaches real owners untested. */
  enabled: boolean;
  /** Public origin that serves /media/<file>, e.g. https://omni.example.com */
  baseUrl: string;
}

export const MAX_CARDS_PER_CONVERSATION = 2;

export const cardsFromEnv = (env: Record<string, string | undefined>): CardsConfig => ({
  enabled: env.LIA_CARDS === "on",
  baseUrl: (env.PUBLIC_BASE_URL || "https://omni.example.com").replace(/\/$/, ""),
});

/** Keys of the cards already sent in this conversation. */
export function sentCardKeys(history: Message[]): Set<string> {
  const out = new Set<string>();
  for (const m of history) {
    const k = (m.meta as { media?: { key?: string } }).media?.key;
    if (k) out.add(k);
  }
  return out;
}

/**
 * The card to send after Lía's text reply, or null. `history` is the conversation before this reply.
 * Never in the first reply unless the customer explicitly asked how it works, so the introduction (and the line saying she is an AI) lands first.
 */
export function pickCard(customerText: string, history: Message[]): Card | null {
  const sent = sentCardKeys(history);
  if (sent.size >= MAX_CARDS_PER_CONVERSATION) return null;
  const firstReply = !history.some((m) => m.sender === "ai" && !m.meta.courtesy);
  for (const c of CARDS) {
    if (sent.has(c.key) || !c.intent.test(customerText)) continue;
    if (firstReply && c.key !== "ruta") return null;
    return c;
  }
  return null;
}

export const cardUrl = (cfg: CardsConfig, c: Card) => `${cfg.baseUrl}/media/lia/${c.file}`;
