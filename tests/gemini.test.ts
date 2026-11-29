import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../server/db.js";
import { Crm } from "../server/crm.js";
import { seedIfEmpty } from "../server/seed.js";
import { chainProviders, geminiProvider, handleInbound, makeProvider, nvidiaProvider } from "../server/agent.js";

let crm: Crm;
beforeEach(() => {
  crm = new Crm(openDb(":memory:"));
  seedIfEmpty(crm);
});

type Call = { url: string; init: any; body: any };
const fakeFetch = (handler: (c: Call) => { status?: number; json: unknown }) => {
  const calls: Call[] = [];
  const f = (async (url: string, init: any) => {
    const c = { url: String(url), init, body: init?.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const r = handler(c);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
};
const completion = (message: object) => ({ json: { choices: [{ message }] } });
const analysis = (args: object) =>
  completion({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "update_crm", arguments: JSON.stringify(args) } }] });
const isAnalysis = (c: Call) => !!c.body.tools;
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

describe("Gemini provider (OpenAI-compatible endpoint)", () => {
  it("calls Google's endpoint with the key, the model and an OpenAI-shaped body without vendor fields", async () => {
    const { f, calls } = fakeFetch((c) => (isAnalysis(c) ? analysis({ interest: "cartera", score: 40 }) : completion({ content: "Claro, cuéntame cómo cobras hoy." })));
    const id = crm.createContact({ name: "Visitante 31" }).id;
    const r = await handleInbound(crm, geminiProvider({ apiKey: "gem-key", models: ["gemini-3.6-flash"], fetchImpl: f }), id, "hola, me interesa ordenar la cartera");
    expect(r.reply).toContain("cuéntame");
    expect(r.provider).toBe("gemini:gemini-3.6-flash");
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.url).toBe(GEMINI_URL);
      expect(c.init.headers.Authorization).toBe("Bearer gem-key");
      expect(c.body.model).toBe("gemini-3.6-flash");
      expect(c.body.chat_template_kwargs).toBeUndefined();
      expect(c.body.max_completion_tokens).toBeUndefined();
      expect(c.body.reasoning_effort).toBe("none"); // with thinking on, the 3.x Flash replies come back cut ("¡Hola! Qué")
      expect(c.body.max_tokens).toBeGreaterThanOrEqual(400);
      expect(c.body.messages[0].role).toBe("system");
      expect(typeof c.body.temperature).toBe("number");
      expect(typeof c.body.max_tokens).toBe("number");
    }
    const a = calls.find(isAnalysis)!;
    expect(a.body.tool_choice).toBe("auto"); // the only tool_choice Google documents for this endpoint
    expect(a.body.tools[0].function.name).toBe("update_crm");
    const reply = calls.find((c) => !isAnalysis(c))!;
    expect(reply.body.tools).toBeUndefined();
    expect(crm.getContact(id)!.fields.interest).toBe("cartera");
  });

  it("GEMINI_REASONING can turn thinking on (with a bigger budget) and GEMINI_TOOL_CHOICE can force the analyst", async () => {
    const { f, calls } = fakeFetch((c) => (isAnalysis(c) ? analysis({}) : completion({ content: "listo" })));
    const id = crm.createContact({ name: "Visitante 32" }).id;
    await handleInbound(crm, geminiProvider({ apiKey: "k", models: ["gemini-3.6-flash"], reasoning: "low", toolChoice: "function", fetchImpl: f }), id, "hola");
    for (const c of calls) {
      expect(c.body.reasoning_effort).toBe("low");
      expect(c.body.max_tokens).toBeGreaterThanOrEqual(1024);
    }
    expect(calls.find(isAnalysis)!.body.tool_choice).toEqual({ type: "function", function: { name: "update_crm" } });
  });

  it("an invalid key (Google answers 400 API_KEY_INVALID) aborts at once instead of trying every model", async () => {
    const { f, calls } = fakeFetch(() => ({ status: 400, json: { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } } }));
    const id = crm.createContact({ name: "Visitante 33" }).id;
    const r = await handleInbound(crm, geminiProvider({ apiKey: "bad", models: ["gemini-3.6-flash", "gemini-3.5-flash"], fetchImpl: f }), id, "hola");
    expect(r.replied).toBe(false);
    expect(crm.messages(id).at(-1)!.body).toMatch(/rechazó la clave/);
    expect(calls.every((c) => c.body.model === "gemini-3.6-flash")).toBe(true); // the second model is never tried
  });

  it("a 503 (high demand) on one model moves on to the next Gemini model", async () => {
    const { f, calls } = fakeFetch((c) => {
      if (c.body.model === "gemini-3.6-flash") return { status: 503, json: { error: { code: 503, status: "UNAVAILABLE" } } };
      return isAnalysis(c) ? analysis({}) : completion({ content: "Hola, cuéntame" });
    });
    const id = crm.createContact({ name: "Visitante 35" }).id;
    const r = await handleInbound(crm, geminiProvider({ apiKey: "g", models: ["gemini-3.6-flash", "gemini-3.5-flash"], fetchImpl: f }), id, "hola");
    expect(r.provider).toBe("gemini:gemini-3.5-flash");
    expect(r.reply).toMatch(/cuéntame/);
    expect(calls.some((c) => c.body.model === "gemini-3.6-flash")).toBe(true);
  });

  it("falls back to NVIDIA when Gemini is down", async () => {
    const { f, calls } = fakeFetch((c) => {
      if (c.url.startsWith("https://generativelanguage.googleapis.com")) return { status: 503, json: { error: "overloaded" } };
      return isAnalysis(c) ? analysis({}) : completion({ content: "Hola, te ayudo con eso." });
    });
    const provider = chainProviders([
      geminiProvider({ apiKey: "g", models: ["gemini-3.6-flash"], fetchImpl: f }),
      nvidiaProvider({ apiKey: "n", models: ["m/nv"], fetchImpl: f }),
    ]);
    const id = crm.createContact({ name: "Visitante 34" }).id;
    const r = await handleInbound(crm, provider, id, "hola");
    expect(r.provider).toBe("nvidia:m/nv");
    expect(r.reply).toMatch(/^Hola, te ayudo con eso/);
    expect(calls.some((c) => c.url === GEMINI_URL)).toBe(true);
    expect(calls.some((c) => c.url === "https://integrate.api.nvidia.com/v1/chat/completions")).toBe(true);
  });

  it("makeProvider: GEMINI_API_KEY or GOOGLE_API_KEY, GEMINI_MODEL list, order OpenAI > Gemini > NVIDIA, AI_PROVIDER=gemini keeps NVIDIA behind", () => {
    expect(makeProvider({ GEMINI_API_KEY: "g" }).name).toBe("gemini:gemini-3.6-flash");
    expect(makeProvider({ GEMINI_API_KEY: "g" }).models).toEqual(["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.8-flash"]);
    expect(makeProvider({ GOOGLE_API_KEY: "g" }).name).toBe("gemini:gemini-3.6-flash");
    const custom = makeProvider({ GEMINI_API_KEY: "g", GEMINI_MODEL: "gemini-3.8-flash, gemini-3.7-flash" });
    expect(custom.name).toBe("gemini:gemini-3.8-flash");
    expect(custom.models).toEqual(["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash"]);
    expect(makeProvider({ OPENAI_API_KEY: "sk", GEMINI_API_KEY: "g" }).name).toMatch(/^openai:/);
    expect(makeProvider({ GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" }).name).toMatch(/^gemini:/);
    const forced = makeProvider({ AI_PROVIDER: "gemini", OPENAI_API_KEY: "sk", GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" });
    expect(forced.name).toMatch(/^gemini:/);
    expect(forced.models).toContain("nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(forced.models).not.toContain("gpt-6-luna");
    expect(makeProvider({ AI_PROVIDER: "nvidia", GEMINI_API_KEY: "g", NVIDIA_API_KEY: "n" }).models).not.toContain("gemini-3.6-flash");
  });
});
