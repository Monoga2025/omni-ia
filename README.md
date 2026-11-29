# Omni IA

> **Archived: Loovo moved to Chatwoot in Dec 2026; no longer maintained.** The code is published as-is for reference.

Omni IA is a self-hosted omnichannel inbox, a CRM pipeline and an AI sales agent in one app. It talks to customers over the official WhatsApp Cloud API, Instagram (including comment automation), Messenger and a web chat widget, and it can sync contacts to Odoo. It is single-tenant: one deployment serves one business.

![Unified inbox across WhatsApp, Instagram, Messenger and web chat. Demo data is fictional.](docs/screenshots/crm-inbox.png)

## Features

- Unified inbox: WhatsApp (official Cloud API), Instagram DMs, Messenger and an embeddable web chat widget.
- AI agent that replies, qualifies leads and hands off to a human. Provider chain: OpenAI, Gemini, NVIDIA NIM, Anthropic. Without any key, a rule engine answers (demos only).
- Deterministic guards that rewrite or hand off drafts that invent prices, schedules, payment links or guarantees.
- Kanban pipeline with lifecycle stages, tags, custom fields and lead score.
- Flow builder, automation rules and manual follow-up sequences ("Today" view).
- Instagram comment automation: keyword triggers, public reply plus private DM.
- Pre-rendered image cards the agent can send on WhatsApp.
- Delivery safety modules: business-hours guard, outbound marker guard, inbound message debounce (memory or Redis).
- Analytics and an AI suggest-reply helper.
- Odoo sync is done by an external module and is not part of this repo; Omni only exposes the contact data.

## Stack

Node 24 (`node:sqlite`), Hono, TypeScript, React 19, Vite, Tailwind 4, React Flow, dnd-kit, Vitest.

## Run it

```bash
npm ci
npm run build
cp .env.example .env     # fill in values, never commit .env
ADMIN_PASSWORD=change-me npm start   # http://localhost:3000
npm test
npm run typecheck
```

Docker: `docker build -t omni-ia .`, then run with a volume on `/data` and your env file. On an empty database it seeds a fictional demo business; replace it in Settings.

## Security notes

- Set `ADMIN_PASSWORD` and serve over HTTPS. Sessions use HttpOnly cookies and login is rate-limited.
- Set `META_APP_SECRET` to reject forged webhooks.
- Channel credentials live only in environment variables.
- The seed data and agent prompts are Spanish examples written for a Colombian sales team; adapt them before reuse.

## Known limits

- One business, one admin password; no per-agent accounts.
- WhatsApp free text only works within 24 hours of the customer's last message.
- Most channels were validated against simulated APIs in tests; review before production use.

## License

MIT, see `LICENSE`.
