import type { Crm, Sender } from "./crm.js";

const DAY = 86_400_000;

type Msg = [Sender, string, Record<string, unknown>?];
const tc = (name: string, input: Record<string, unknown>, result: string) => ({ name, input, result });

interface Demo {
  name: string; phone: string; channel: string; ago: number; stage: string; score: number;
  tags: string[]; budget?: string; human?: boolean; msgs: Msg[];
}

/** Seeds stages, rules, Loovo knowledge base and follow-up sequence for Business Summit. */
export function seedIfEmpty(crm: Crm, now = Date.now(), opts: { demoContacts?: boolean } = {}): boolean {
  const n = Number((crm.db.prepare("SELECT COUNT(*) AS c FROM stages").get() as { c: number }).c);
  if (n > 0) return false;

  const ids: Record<string, number> = {};
  const mk = (name: string, color: string, patch: Parameters<Crm["updateStage"]>[1]) => {
    const s = crm.createStage(name);
    crm.updateStage(s.id, { color, ...patch });
    ids[name] = s.id;
    return s.id;
  };
  mk("Nuevo (Escaneó QR)", "#71717a", {
    is_default: true, ai_mode: "qualify", ai_temperature: 35,
    ai_prompt: "Saluda con calidez desde el Business Summit, averigua el nombre, nombre de la empresa y cuántos vendedores o cotizaciones manejan al día. Una pregunta por mensaje.",
    stage_rule: "Todo empresario nuevo que escanea el QR en el Business Summit entra aquí.",
  });
  mk("Calificando (Dolor)", "#0ea5e9", {
    ai_mode: "qualify", ai_temperature: 45,
    ai_prompt: "Pregunta cómo cotizan hoy (Excel, ERP, catálogo PDF) y cuántas solicitudes por WhatsApp se les quedan en visto o tardan más de 1 hora. No des precios todavía.",
    stage_rule: "Mover aquí cuando el empresario respondió y contó a qué se dedica su empresa.",
  });
  mk("Diagnóstico 15 min", "#8b5cf6", {
    ai_mode: "nurture", ai_temperature: 65,
    ai_prompt: "Invita a agendar el diagnóstico gratis de 15 minutos con un pedido real de su equipo (texto, audio o foto) para mostrarle cómo cotizaría Loovo 24/7 con su lista de precios.",
    stage_rule: "Mover aquí cuando confirme que tiene dolor con las cotizaciones/vendedores o quiera ver cómo funciona con un caso suyo (puntaje >= 30).",
  });
  mk("Propuesta de Piloto", "#f59e0b", {
    ai_mode: "close_aggressive", ai_temperature: 85,
    ai_prompt: "Recuerda que hay cupos limitados para el piloto (texto de ejemplo; ajusta o elimina). Resuelve dudas sobre el piloto (un equipo, un canal, su lista de precios actual sin cambiar ERP) y coordina el cierre.",
    stage_rule: "Mover aquí cuando ya mostró su pedido real, pidió reservar uno de los 3 cupos de piloto o el puntaje llegue a 55.",
  });
  mk("Cupo Cerrado", "#10b981", {
    is_won: true, ai_mode: "support", ai_temperature: 20,
    ai_prompt: "Confirma su cupo de piloto de Loovo, explica los pasos para recibir su catálogo/lista de precios y queda disponible para soporte.",
    stage_rule: "Mover aquí cuando confirme su cupo de piloto.",
  });
  mk("Perdido / No Encaja", "#ef4444", {
    is_lost: true, ai_mode: "nurture", ai_temperature: 10,
    ai_prompt: "No insistas. Agradece haber conversado en el Business Summit y deja la puerta abierta.",
    stage_rule: "Mover aquí cuando diga claramente que no le interesa o no maneje cotizaciones.",
  });

  crm.setBusiness({
    name: "Loovo",
    agent_name: "Lía",
    style_notes: "colombiana de Bucaramanga, ejecutiva, cálida y directa; usa de vez en cuando listo, claro, mira, dale, con gusto; tutea; cero lenguaje robótico de call center",
    description: "Integrador de IA y software para empresas en Colombia (Bucaramanga, Santander). Entrenamos agentes de IA que cotizan 24/7 por WhatsApp con el catálogo, inventario y reglas de la empresa para que los vendedores humanos solo se dediquen a cerrar.",
    tone: "directo, claro, empresarial y cercano; tutea al empresario",
    hours: "Atención IA 24/7. Diagnósticos con el equipo humano: Lunes a sábado 7:00 a. m. - 7:00 p. m.",
    goals: "Agendar el diagnóstico gratuito de 15 minutos con un pedido real del cliente para asignarle uno de los 3 cupos disponibles del Business Summit",
    handoff_rules: "el empresario confirma día/hora para la reunión de 15 minutos, envía su catálogo/Excel real o pide hablar directamente con the account owner",
  });

  crm.addKnowledge(
    "Oferta Business Summit (5 Cupos de Piloto)",
    "Abrimos 5 cupos de piloto con condición especial para empresas del Business Summit. Los cupos son un texto de ejemplo; ajusta o elimina esta oferta. Si en el diagnóstico de 15 minutos el empresario no ve cómo le sirve, no sigue y no paga nada por esa conversación.",
  );
  crm.addKnowledge(
    "Qué hace Loovo (Cotizaciones B2B 24/7)",
    "Loovo lee las solicitudes que llegan al WhatsApp de la empresa en texto, audio o foto. Consulta el catálogo, la lista de precios, el inventario y las reglas autorizadas por la empresa. Si al pedido le falta un dato (como la medida de una broca o referencia), nunca inventa precios: le pregunta al cliente o deja la duda marcada. Arma y envía la cotización en PDF (o el vendedor la aprueba antes de enviar, según decida la empresa) y hace seguimiento automático para que el pedido no se enfríe.",
  );
  crm.addKnowledge(
    "Qué incluye el Piloto y Precios",
    "El piloto incluye: 1) Diagnóstico con una cotización real de la empresa, 2) Montaje con su lista de precios y catálogo actual (empezando por los productos que más vende, sin cambiar su ERP), 3) IA respondiendo WhatsApp 24/7 (texto, audio y foto), 4) Cotizaciones con sus reglas y 5) Seguimiento automático. No publicamos tarifas genéricas porque el precio fijo del piloto se define justo después del diagnóstico de 15 minutos viendo cuántas referencias y reglas maneja el equipo.",
  );
  crm.addKnowledge(
    "Casos reales y Contacto",
    "Ejemplo de base de conocimiento: sustituye este texto por los casos, contactos y enlaces reales de tu negocio.",
  );

  crm.createRule({
    name: "Follow-up Propuesta de Cupo", trigger_type: "stage_enter", trigger_stage_id: ids["Propuesta de Piloto"]!, trigger_value: "",
    action_type: "send_message", enabled: false,
    action_value: "Hola {{name}}, te dejé separado provisionalmente uno de los 3 cupos de piloto del Business Summit. ¿Revisamos hoy los 15 minutos con un pedido real tuyo?",
  });
  crm.createRule({
    name: "Bienvenida al Cupo de Piloto", trigger_type: "stage_enter", trigger_stage_id: ids["Cupo Cerrado"]!, trigger_value: "",
    action_type: "send_message", enabled: true,
    action_value: "¡Bienvenido a Loovo, {{name}}! Tu cupo de piloto quedó confirmado. Ya nuestro equipo te contacta para recibir tu lista de precios.",
  });
  crm.createRule({
    name: "Etiquetar cupo cerrado", trigger_type: "stage_enter", trigger_stage_id: ids["Cupo Cerrado"]!, trigger_value: "",
    action_type: "add_tag", action_value: "cupo-piloto", enabled: true,
  });
  crm.createRule({
    name: "Marcar leads calientes (>=70)", trigger_type: "score_gte", trigger_stage_id: null, trigger_value: "70",
    action_type: "add_tag", action_value: "lead-caliente", enabled: true,
  });
  crm.createRule({
    name: "VIP pasa a the account owner", trigger_type: "tag_added", trigger_stage_id: null, trigger_value: "vip",
    action_type: "handoff", action_value: "Empresario VIP en el evento", enabled: true,
  });

  // Create the default 4-step Business Summit Follow-up Sequence so no client falls into the abyss!
  const seq = crm.createSequence({
    name: "Seguimiento Business Summit (Anti-Abismo)",
    exit_on_reply: true,
    steps: [
      {
        channel: "whatsapp",
        title: "Toque 1 (Inmediato tras escanear QR): Pedir 1 cotización real",
        delay_minutes: 0,
        template: "Hola {{nombre}}, qué gusto saludarte hoy en el Business Summit. Para que veas a Loovo cotizando con tus propios productos en los 15 min de diagnóstico, reenvíame por aquí una foto, audio o lista de WhatsApp que te hayan pedido esta semana. ¿A qué hora te queda bien que lo miremos mañana?",
      },
      {
        channel: "whatsapp",
        title: "Toque 2 (+4 horas): Recordatorio de dolor (clientes en visto)",
        delay_minutes: 240,
        template: "Hola {{nombre}}, ¿cómo va el evento? Mientras hablábamos me quedé pensando en las cotizaciones que llegan a tu WhatsApp fuera de horario. Si quieres, mándame solo 3 productos de tu lista de precios y te muestro en vivo cómo los cotiza nuestra IA 24/7.",
      },
      {
        channel: "whatsapp",
        title: "Toque 3 (+24 horas): Escasez real de los 3 cupos",
        delay_minutes: 1440,
        template: "{{nombre}}, ¿cómo vas? Hoy estamos cerrando la agenda de los diagnósticos de 15 min para los 3 cupos disponibles del Business Summit (recuerda que si en el diagnóstico no ves cómo te sirve, no sigues). ¿Te agendo mañana a las 9:00 a. m. o te queda mejor a las 3:00 p. m.?",
      },
      {
        channel: "whatsapp",
        title: "Toque 4 (+48 horas): Cierre de cupo / Último toque",
        delay_minutes: 2880,
        template: "Hola {{nombre}}, te escribo por última vez para no molestarte: ¿prefieres que liberemos tu espacio de revisión para otra empresa del evento o alcanzamos a ver un pedido real tuyo de 15 minutos esta semana?",
      },
    ],
  });

  const demo: Demo[] = [
    {
      name: "Acme Radio Supply (example)", phone: "+57 310 555 0101", channel: "whatsapp", ago: 1, stage: "Cupo Cerrado", score: 96, budget: "Piloto B2B", tags: ["cupo-1", "cupo-piloto", "summit"],
      msgs: [
        ["customer", "Hola Loovo, vengo del Business Summit y quiero uno de los cupos"],
        ["ai", "¡Hola! Qué gusto saludarte. Te habla Lía de Loovo. Cuéntame, ¿de qué empresa nos escribes y qué productos cotizan por WhatsApp?"],
        ["customer", "Somos Acme Radio Supply (example), distribuimos equipos de radiocomunicaciones y accesorios técnicos. Queremos tomar el Cupo #1 del piloto."],
      ],
    },
    {
      name: "Example Industrial Co. (example)", phone: "+57 315 555 0102", channel: "whatsapp", ago: 1, stage: "Cupo Cerrado", score: 94, budget: "Piloto B2B", tags: ["cupo-2", "cupo-piloto", "summit"],
      msgs: [
        ["customer", "Hola Loovo, vengo del Business Summit y quiero separar el segundo cupo de piloto"],
        ["human", "¡Listo equipo Example Industrial Co. (example)! Confirmado el Cupo #2 del evento. Agendamos arranque con su lista de precios."],
      ],
    },
    {
      name: "Carlos Gómez (Ferretería Mayorista)", phone: "+57 300 555 0103", channel: "whatsapp", ago: 0, stage: "Diagnóstico 15 min", score: 68, budget: "Por definir en diagnóstico", human: true, tags: ["summit", "quiere-demo", "lead-caliente"],
      msgs: [
        ["customer", "Hola Loovo, vengo del Business Summit y quiero uno de los cupos. Nos llegan unas 30 cotizaciones diarias por WhatsApp en audio y foto."],
        ["human", "Hola Carlos, qué gusto habernos visto en el evento. Ya te inscribí en la secuencia de seguimiento para revisar tu pedido real en 15 minutos."],
        ["note", "Ejemplo de prospecto en seguimiento activo (inscrito en la secuencia Anti-Abismo). Puedes probar el botón 'Sugerir con IA' o ir a la pestaña 'Hoy' para enviarle el seguimiento por WhatsApp en 1 clic."],
      ],
    },
  ];

  if (opts.demoContacts === false) return true;
  const stageIdByName = (name: string) => ids[name]!;
  for (const d of demo) {
    const c = crm.createContact({ name: d.name, phone: d.phone, channel: d.channel });
    for (const [sender, body, meta] of d.msgs) {
      crm.addMessage(c.id, sender, body, meta ?? {});
      const calls = (meta?.tool_calls ?? []) as { name: string }[];
      if (calls.length) crm.logEvent(c.id, "ai_turn", { provider: "local-engine", tools: calls.map((t) => t.name) }, "ai");
    }
    if (d.stage !== "Nuevo (Escaneó QR)") crm.moveStage(c.id, stageIdByName(d.stage), "human");
    for (const t of d.tags) crm.addTag(c.id, t, "human");
    if (d.budget) crm.setFields(c.id, { budget: d.budget, evento: "Business Summit" }, "human");
    if (d.human) crm.patchContact(c.id, { handler: "human" });
    crm.db.prepare("UPDATE contacts SET score=?, unread=0 WHERE id=?").run(d.score, c.id);
    if (d.stage === "Diagnóstico 15 min") {
      crm.enroll(c.id, seq.id, "human");
    }
  }
  return true;
}
