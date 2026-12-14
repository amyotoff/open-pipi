# Open PiPi

**A self-hosted AI companion for households and teams — with a long memory, a steady character,
and an Atelier for the abilities it needs next.**

Every family and office has a small kingdom of unfinished business: promises made in passing,
decisions buried in chat, and splendid ideas that have mislaid their owners. PiPi joins you in
Telegram and quietly gathers the threads before they tangle. It remembers plans and preferences,
turns discussions into tasks and briefs, researches questions, and helps the next person carry the
work forward. One PiPi can serve a household, a project team, or an entire office while each
conversation keeps its proper context.

PiPi does not wake with an empty head every morning. Its structured memory keeps current work close
at hand, distils older events into useful recollections, and leaves the exact conversation
searchable when the wording matters. A timeline and journal preserve the course of events; a
source-backed, citable wiki turns the knowledge you choose to keep into something the whole group
can use. Each private conversation keeps its own memory, and nothing enters the shared library
until its owner chooses to put it there.

PiPi arrives as **Jeeves** — courteous, discreet, and rather fond of putting things in order —
but that is only the opening chapter. Shape its voice, role, speciality, skills, and standing rules.
Make it a brisk office coordinator, a patient family tutor, or a tireless researcher. Its character
stays consistent within each group or private conversation, across sessions, restarts, and software
updates, until you decide to [change it](#packs-and-plug-and-play).

When PiPi meets a task for which it lacks the proper instrument, it can place an order with its
**Atelier**. There, a missing capability becomes a visible request; repeated needs gather weight,
and the request can become a concrete implementation ticket. Each Atelier request remains a visible,
reviewable commission for its owner or developer.

Run PiPi on your computer, a Raspberry Pi, or a server that stays awake while you do not. Its memory
and configuration remain on your infrastructure, and you choose the models behind it through
OpenRouter or direct OpenAI, Anthropic, and Gemini connections.

Installing PiPi is, happily, the least adventurous part. Hand the repository to **Codex or Claude
Code**: the guided pipeline safely installs and verifies PiPi, then opens a private local page where
you connect AI and Telegram without placing secrets in the chat. A few small introductions, and
PiPi is ready for its first assignment.

**[Ask your coding agent to install PiPi →](#let-your-coding-agent-set-it-up)**

[![CI](https://github.com/amyotoff/open-pipi/actions/workflows/ci.yml/badge.svg)](https://github.com/amyotoff/open-pipi/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-2.5.0-informational.svg)](package.json)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-green.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue.svg)](https://www.typescriptlang.org)

## PiPi 2.5 Xmass

Xmass is the release after v2.9.0. For an upgrade, select the `v2.5.0` tag explicitly once published. Sorting tags by version number will put v2.9.0 first.

Tell PiPi when to check in, what would be worth hearing about, and when to leave a subject alone. Each conversation has its own rhythm. A quiet check with no new signal uses zero model calls.

| Try saying this in Telegram | What happens |
| --- | --- |
| “Check in at 9 and 5. Until Friday, check hourly from 9 to 6.” | PiPi uses the temporary hours through Friday, then resumes the ordinary rhythm in the chat’s time zone. |
| “When someone here says ‘the hall is open’, come back with the cheaper venue.” | PiPi saves the promise. When the phrase arrives in that chat, it uses the earlier conversation to answer. “Drop the venue comparison” cancels the outstanding promise. |
| “What do you do on your own? Skip the morning brief today.” | PiPi lists routines and open promises. The morning brief resumes at its next scheduled occurrence. |
| “A heart on a simple thanks is enough.” | PiPi can react directly to the original message. “Fewer reactions” and “no reactions here” are chat preferences. A question still gets a text reply. |

Guided setup starts with one main model. Under **Models** you can give heartbeat its own Bison 31B, Liquid d1.3 Ultra, or custom model. You can also change the heartbeat model from the chat. Phone calls and store checkout are separate optional modules. [Release notes](CHANGELOG.md) · [Heartbeat guide and examples](docs/next-release-heartbeat.md) · [Optional modules](docs/addons.md)

## TL;DR

- Open PiPi is a self-hosted assistant runtime you can actually read, fork, and change.
- The main runtime unit is a `space`: one conversation, owning its own memory, behavior, permissions, and history.
- A `transport` — `Telegram`, the local web client, `Discord`, `WhatsApp`, `Gmail` — is only a way *into* a space. Adding one touches no core code.
- A space can be reachable from several transports at once, and a reply goes to all of them, so a question asked in the browser is still answered in the Telegram group.
- Outbound messages go through a durable outbox: retries with backoff, ordering per conversation, and nothing lost to a restart.
- A `pack` changes the assistant's voice, enabled skills, default policies, seeded tasks, and optional pack-local tools.
- A `grounding` holds stable facts and operating rules. Memory handles the changing stuff.
- There is a local web client and, for owners, a dashboard showing health, spaces, stuck deliveries, the wiki, and memory. Off by default, loopback-only.
- The guided local path is one command: `pnpm setup`. It opens a private browser page for OpenRouter, Telegram, owner pairing, and the first runtime check.
- `DATA_DIR` is the assistant's suitcase: database, auth state, restore points, and pinned per-space behavior all live there.
- Safe updates are meant to preserve both memory and behavior. Existing spaces keep their current pack + grounding snapshot until you intentionally switch them.
- If you want something hackable rather than a hosted SaaS or a no-code agent builder, this repo is aimed at that.

## Quickstart

The guided path runs locally on macOS or Linux. You need a Telegram account and an OpenRouter
connection with available credit. PiPi helps you connect both in a private browser page.

### Let your coding agent set it up

Paste this into Codex or Claude Code:

> Install and configure Open PiPi from https://github.com/amyotoff/open-pipi. Use my existing checkout
> if there is one. Follow `CODING_AGENT_INSTALLATION.md`, verify the install, then start `pnpm setup`
> and open its local page for me. I will enter credentials privately on that page. Do not ask me
> to paste them into chat, and enable background startup only if I choose it on the page.

The agent handles the installation; you complete the connection steps below. PiPi starts as
**Jeeves**, a calm personal assistant. You can change its tone, rules, and specialization later.
Existing installations keep their current personality and owner context when setup is reopened.

The [coding-agent runbook](CODING_AGENT_INSTALLATION.md) also supports an install-only request,
which stops before configuration and startup. To install it yourself, follow steps 1–3.

### 1. Requirements

- Node.js 24+
- `pnpm` 10 (the repo pins `10.26.2`; Corepack is optional and is not bundled with every Node release)

The guided page helps you connect OpenRouter and create or connect a Telegram bot. It links your
Telegram account without asking you to find a numeric owner ID.

Optional:

- Docker for `sandboxd`, `Ollama`, and Chromium
- credentials for `Discord`, `WhatsApp`, or `Gmail`

### 2. Install

```bash
git clone https://github.com/amyotoff/open-pipi.git
cd open-pipi
pnpm install --frozen-lockfile
pnpm build
```

If `pnpm` is missing and your Node distribution includes Corepack, run `corepack enable` before the install block. Otherwise install pnpm 10 using your normal toolchain manager.

Lean Telegram-only install:

```bash
pnpm install --frozen-lockfile --no-optional
```

That skips optional support for `Discord`, `WhatsApp`, `Gmail`, and browser automation. Use the full install if you want those features.

If you later enable `Discord`, `WhatsApp`, or `Gmail` in `.env` without reinstalling the optional packages, PiPi will fail fast with a clear startup error instead of partially booting. Browser automation is loaded on demand, so missing browser packages fail when a browser-based skill is invoked.

### 3. Guided local setup

```bash
pnpm setup
```

The command opens a page available only on your computer. Run it again to resume an incomplete
setup or manage the current installation.

1. **Connect AI.** Sign in through OpenRouter or enter an existing key in the private field. PiPi
   checks text and tool calls using that connection; the guided setup does not require a second
   Gemini key. OpenRouter bills model usage separately from ChatGPT or Claude subscriptions.
   PiPi starts with one model for chat, tools and scheduled heartbeat reviews. Under **Models** you can
   choose a different main model or give heartbeat its own model.
2. **Connect Telegram.** Follow the short BotFather guide to create a bot, or enter an existing
   bot token privately. Open the one-time link, press Start in Telegram, then confirm **This is me**
   on the setup page. You do not need to find your numeric Telegram ID.
3. **Try PiPi.** Choose **Try now** and send your bot a normal message. A delivered reply completes
   the conversation check. Keep the setup command running during this temporary trial.
4. **Keep it running, if you want.** After the reply, choose **Keep running in background**. The
   page confirms when setup can close. On supported macOS/Linux systems, the user service starts
   after you sign in; PiPi is unavailable while the computer is asleep or off. Use **Stop PiPi**
   on the setup page to stop the runtime.

Image analysis and web search may need additional [provider configuration](docs/llm-gateway.md).

Telegram voice messages are opt-in. Set `PIPI_TELEGRAM_VOICE_MODEL` to an audio-capable
Gemini model and configure `GEMINI_API_KEY` to send voice audio to Gemini for transcription.
Approved senders can submit recordings up to 3 minutes and 8 MiB in supported chats.
Transcripts are stored in conversation history and follow the same routing and approvals as text.

Language, time zone, a few facts about you, and a current task are optional. Private context is
saved only when you choose to save it; changes made while PiPi is running apply after restart.
Tell PiPi how to change its tone and standing rules in conversation. Use `/pack` to see installed
specializations and `/pack mutate <id>` to switch to one. Reopening setup does not reset it to Jeeves.

Setup stores settings and credentials locally under `DATA_DIR` (default: `data/`), with credentials
in a private file. It does not edit `.env`; existing `.env` values and exported environment settings
take precedence. Credentials belong in the local page, never in the coding-agent chat.

If the browser does not open, run `pnpm setup -- --show-link` in your own terminal and open the
short-lived local link privately. `pnpm setup -- --json` gives an agent a read-only status snapshot
without opening a page or making connection checks.

Once the guided setup works, continue with [Telegram flow](#telegram-flow). The sections below
are optional operator paths.

## Manual setup (optional)

For the **agent-onboarding MVP** — give a coding agent one link, install locally, connect privately,
and verify the first Telegram reply — see [the experiment guide](docs/agent-onboarding.md).
MCP personalization is optional; the public Cloudflare page serves instructions for the local runtime.


Skip this section when using the guided page. For manual setup, copy the public template first:

```bash
cp config.example .env
```

Then edit `.env`. These are the key vars:

```dotenv
TELEGRAM_BOT_TOKEN=...
LLM_PROVIDER=openrouter
OPENROUTER_API_KEY=...
GEMINI_API_KEY=...
OWNER_TG_IDS=123456789
TZ=UTC
```

This is the complete default route: OpenRouter handles text, while direct Gemini handles tool turns, vision, and grounded search. A text-only install can omit `GEMINI_API_KEY`; `pnpm setup:check` will still report it ready to start, with warnings that those three capabilities will fail until their selected provider key is configured.

To give your assistant its own name (used in greetings and group mentions):

```dotenv
BOT_DISPLAY_NAME=Alfred
BOT_NAME_ALIASES=alfred,альфред
```

If you also want non-Telegram owners, add channel-qualified identities:

```dotenv
OWNER_IDENTITIES=discord:123456789,whatsapp:+393331234567,gmail:me@example.com
```

If you only care about Telegram for now, you can leave the other channel vars empty.

Check the setup without starting the bot or exposing secret values:

```bash
pnpm setup:check
```

The command reports missing required values, unsafe owner access, invalid pack/grounding IDs, data-directory permissions, and missing dependencies for optional channels you enabled. `pnpm setup:check -- --json` returns the same read-only result for scripts.

### Optional grounding bootstrap

The guided setup already supplies a neutral Jeeves starter. Use this separate, LLM-backed command
only when you want to generate grounding files from a description:

```bash
pnpm bootstrap
```

The bootstrap script:

- asks for a short description of the assistant
- creates `src/groundings/<slug>/`
- tells you which `BOOTSTRAP_PACK` and `BOOTSTRAP_GROUNDING` values to add to `.env`
- gives you smoke-test prompts for the first run

The manual defaults use the built-in Jeeves pack and `jeeves_personal` grounding; guided setup uses
the neutral `jeeves_starter` grounding. Review generated files before using them: bootstrap can
overwrite a grounding with the same slug. It prints the values to use for your new grounding.

### Run a manually configured installation

```bash
pnpm dev
```

Then open Telegram, DM the bot, and send `/start`.

What happens next:

- the first DM or configured group becomes a `space`
- the space gets its own memory, tasks, artifacts, and pack selection
- the space also gets a pinned pack + grounding snapshot under `DATA_DIR`, so app upgrades do not quietly rewrite its behavior
- PiPi keeps those contexts separate instead of treating every chat like one blob
- `/setup` is the explicit onboarding surface for a fresh space
- `/channel mode ...` controls whether that space is fully conversational, inbox-only, notify-only, or quiet

## Telegram flow

You normally do not need commands: write what you want in a regular message. The visible Telegram menu keeps only everyday outcomes:

- `/start`, `/today`, `/tasks`, `/help`, `/setup`
- `/today` is the daily hub: timeline plus one-tap Brief, Focus, and Review actions
- `/tasks` shows a compact schedule; select a task to run, pause, or resume it, or describe a new task normally
- `/help advanced` reveals technical and owner-only commands when you need them

Advanced setup and operator commands remain available for compatibility:

- `/setup` opens a simple settings screen with one-tap recommended setup
- `/setup apply` reapplies the recommended Jeeves defaults for that space; it is not required after `pnpm setup` and can replace a different pack choice
- `/setup smoke` runs the setup smoke handler
- `/setup reset` returns onboarding to `new` without changing pack or grounding
- `/channel status` shows the current transport and channel mode for this space
- `/channel mode <off|notify_only|inbox|full>` changes how the runtime treats this channel
- `/pack` shows the current pack and lists available packs (detects naked/missing pack)
- `/pack mutate <id>` switches the space to a different assistant pack
- `/backup` creates a manual runtime backup in one step
- `/backup status` shows the latest backup info and a pre-upgrade reminder
- `/approve [browse_web|deep_research]` and `/deny [browse_web|deep_research]` resolve pending risky actions explicitly

## Optional: run the full local stack

If you want local fallback models, safer tool execution, and browser automation, use Docker Compose.

Before starting it, set a strong `SANDBOXD_TOKEN` in `.env`.

```bash
docker compose up -d
```

That stack brings up:

- `pipi-bot`
- `ollama`
- `sandboxd`
- `chromium`

For development on the same machine, add the dev overlay. It builds the image's `dev` target — which keeps `nodemon` and `ts-node`, both stripped from the production image — and mounts `./src`, so an edit on the host restarts the process in the container:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up
```

## Mental Model

| Piece | What it means | Where it lives |
| --- | --- | --- |
| `space` | One runtime context for a conversation, reachable from one or more transports | SQLite + runtime |
| `binding` | Maps an external endpoint (a Telegram chat, a web room) to a space | SQLite |
| `participant` | One person, with an identity per transport they use | SQLite |
| `pack` | Persona, enabled skills, defaults, seeded tasks, and optional pack tools | source in `src/packs/*`, active snapshot in `DATA_DIR/space-behavior/*` |
| `grounding` | Stable facts, people, glossary, and operating rules | source in `src/groundings/*`, active snapshot in `DATA_DIR/space-behavior/*` |
| `memory` | Structured evolving context, not a vague vector blob | SQLite |
| `artifacts` | Durable docs like plans, task lists, walkthroughs, and diffs | SQLite |
| `HTML artifacts` | Shareable pages for long plans, research, reports, meeting notes, daily Briefs, and morning plans | `DATA_DIR/html-artifacts/*` and `DATA_DIR/briefs/*` |


If you only remember one thing, remember this: `packs` shape behavior, `groundings` shape world knowledge, and `spaces` keep everything scoped cleanly. Transports are only ways in.

There is one more practical split worth keeping in mind:

- `setup` tells you whether a space is still being onboarded
- `channel mode` tells the runtime how chatty that channel is allowed to be
- `consent` tells the runtime whether a risky tool call may proceed right now

## Packs And Plug-and-Play

A pack is the product layer. It decides how the assistant behaves in a space without forcing you to rewrite the core runtime.

Each pack can define:

- system prompt / persona
- enabled skills
- default policies
- authority presets
- seeded scheduled tasks
- optional literary-character behavioral calibration
- optional family members for bounded delegation
- optional pack-local tools

### What makes it plug-and-play

You do not need a remote plugin marketplace or a separate control plane. A pack is just a folder under `src/packs`.

Minimal layout:

```text
src/packs/my_pack/
  agent.md
  character.md              # optional behavior-only calibration
  skills.md
  tools.md                  # optional
  tools/
    my_tool.tool.js         # optional
```

What each file does:

- `agent.md`: JSON frontmatter plus the actual system prompt
- `family_members` in `agent.md`: optional delegated roles; each role declares its exact `allowed_tools` allowlist
- `character.md`: optional decision-making calibration; keep speech imitation and fictional roleplay out of it
- `skills.md`: JSON frontmatter describing enabled capabilities and optional hints
- `tools.md`: human-readable notes for pack-specific tools
- `tools/*.tool.js` or `*.tool.ts`: pack-local executable tools

How discovery works:

- in dev, the runtime loads packs from `src/packs/*`
- on build, `pnpm build` copies packs into `dist/packs`
- any folder with an `agent.md` and `skills.md` is treated as an installable pack
- on Telegram, owners can inspect and switch packs with `/pack` and `/pack mutate <id>` (or the older `/space pack <id>`)

Built-in packs:

| Pack | Best for | Notes |
| --- | --- | --- |
| `jeeves` | Personal assistant | Calm, polished PA behavior |
| `office` | Team coordination | Clear operational notes, follow-ups, and briefs |
| `reporter` | Research and reporting | Source-aware topic finding and drafting |
| `tutor` | Teaching and study | Patient explanations and learning follow-through |

This means "plug-and-play" here is literal: drop in a new pack directory, run the app, attach it to a space, and the core runtime keeps working.

Before running or sharing custom content, validate every pack and grounding:

```bash
pnpm content:check
```

The same command is part of `pnpm verify`; use `pnpm content:check -- --json` when another tool needs structured diagnostics.

Start a new extension from a valid, non-destructive scaffold:

```bash
pnpm content:new -- pack my_assistant
pnpm content:new -- grounding my_world
```

Add `--dry-run` to preview the files. Existing content directories are never overwritten.

## Transports

A transport is a way *into* a space, not a place the assistant lives. It carries messages and nothing else — behavior, memory, permissions, and knowledge all belong to the space, so the same conversation can be open on two surfaces at once.

For `Discord`, `WhatsApp`, `Gmail`, and browser-based skills, use the full `pnpm install`. A lean `pnpm install --no-optional` is meant for Telegram-only setups.

| Transport | Status | Notes |
| --- | --- | --- |
| Telegram | Primary / alpha | Fullest UX: commands, group participation, typing, photo flow |
| Web / PWA | Local, read + send | Runs on your own network; sign in, read history, send. See below |
| Discord | Working text adapter | DMs plus one primary channel, Telegram-lite command set |
| WhatsApp | Working text adapter | Owner-operated, DM-first, optional primary group |
| Gmail | Working email-mode adapter | SMTP outbound + IMAP polling inbound, threaded and email-native |
| Slack | Not implemented | No adapter in the repo |

Writing another one: [docs/transports.md](docs/transports.md).

### Bindings: one space, several ways in

A `transport binding` maps an external endpoint — a Telegram chat, a web room — to a space. A space can hold more than one, and a reply goes to every active binding, so a question asked from the browser is still answered in the Telegram group where the rest of the conversation lives.

Existing chats bind themselves on first contact, so adding the bot to a group just works. Nothing needs reconnecting after an upgrade.

### Delivery is durable

Every outgoing message is written to an outbox before any send is attempted, and an in-process worker drains it: retries with backoff, bounded attempts, FIFO per conversation, and resumption after a restart. A crash between deciding to answer and answering does not lose the reply.

### Local web client

Off by default. Turn it on with `PIPI_WEB_ENABLED=true`, then create an account **linked to a participant the assistant already knows**:

```bash
PIPI_WEB_PASSWORD='something long' pnpm web:account -- --username alex --participant <person_id>
```

Run `pnpm web:account -- --list` to see the participant ids. The link is the point: signing in over the web arrives as the *same person* as their Telegram account, with the same memory, membership, and authority.

Then open `http://<host>:3000`. You see the spaces you are a member of and nothing else.

`PIPI_WEB_HOST` stays on `127.0.0.1` unless you mean to reach the assistant from other devices. Binding wider requires an account to exist first — otherwise startup refuses rather than publishing an open assistant to your network.

### The owner dashboard

An owner signing in gets extra sections in the sidebar. Everyone else does not — and the API behind them answers `404`, not `403`, so its existence stays quiet.

| View | Shows | Lets you change |
| --- | --- | --- |
| Overview | Health, queue depth, how spaces, bindings and participants are wired together, and what the assistant is costing | — |
| Spaces | Every space with its pack, grounding, mode, and the transports it is reachable from | Mode, pack, grounding; archive and restore |
| Delivery | What is still queued or has been given up on, with the error | Retry a failed delivery |
| Wiki | The Brain Layer's curated pages and notes, as plain text | — |
| Memory | What the assistant remembers, newest first | — |

Archiving a space hides it and sets its mode to `off`; nothing is deleted, and Restore brings it back. Retrying a failed delivery hands back its attempt budget — useful once the reason it failed is fixed. Both are written to the event log with who did it.

**Budget.** Overview shows today's spend against the daily limit that trips the killswitch, plus a breakdown by model and by space. Local models are counted at zero rather than guessed at. Work that belongs to no conversation — background passes, local triage, and anything recorded before per-space accounting existed — is reported as unattributed instead of being folded into some space's bill.

Settings that live in `.env` — tokens, owners, hosts — are edited in `.env`. A dashboard that edits credentials is an attack surface, not a convenience. For the same reason the wiki and memory are readable but not editable here: the assistant maintains those through its own skills, where a change carries provenance.

### Channel modes

Every space gets one simple runtime mode, applied across its transports:

| Mode | Behavior |
| --- | --- |
| `full` | Normal conversational routing plus notifications |
| `inbox` | Incoming messages are stored, but the assistant does not auto-reply |
| `notify_only` | Conversational routing is off; command replies and system notifications still work |
| `off` | Conversational routing and background notifications are suppressed for that space |

### Telegram external groups

For client or partner Telegram groups, add the bot as an admin, then run this inside the group as an owner:

```text
/channel attach watch
```

This marks the current group as an external space and starts in `watch` mode: incoming messages are stored for cross-chat context, but the assistant does not auto-reply in that group.

Useful external group modes:

```text
/channel watch
/channel external mention_only
/channel external auto
```

- `watch`: store the group transcript, answer questions from other spaces, do not speak in the external group.
- `mention_only`: answer direct `@bot_username` mentions and replies to the bot.
- `auto`: also answer obvious work/request triggers without a direct mention.

Add aliases so the owner can ask about a chat naturally from another space:

```text
/channel alias add AI-Duck Advertising
/channel alias add реклама
```

Inspect attached groups from any owner space:

```text
/channel list
/channel status
```

To disconnect the group from assistant routing:

```text
/channel detach
```

## Core Capabilities

### Structured Memory

Open PiPi uses structured memory instead of a vector database:

- `memory sprint`: the current hot context window for a space
- `recollections`: compacted summaries of older context
- `searchable history`: raw transcripts remain in SQLite for recall and audit

Memory is scoped by `space` first. DMs, groups, channels, and email threads get separate hot memory, work notes, diary entries, and recollections. Person memory can still be global when it is genuinely portable, but chat-only personal notes are bound to the source space.

Legacy memory tables (`resident_notes`, `daily_insights`, and `house_diary`) carry `chat_jid` plus `scope`. Existing rows without those fields are treated as `global`; scoped rows are only recalled in their matching chat. Weekly memory compaction walks all active spaces, so DMs keep their long context too.

The point is simple: keep memory inspectable and practical.

### Knowledge Wiki

Memory holds recent operational state. The Brain Layer holds compiled, citable knowledge — an
LLM wiki in the sense of [Karpathy's pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f):
knowledge is compiled once when a source arrives and then kept current, instead of being
re-derived from raw documents on every question.

One install is one household, department or office — and one **shared wiki**. Every chat
reads it, and anything the owner saves goes into it. Each chat also keeps its own pages:
whatever the assistant filed on its own initiative, plus anything written before the wiki
became shared. Reads check the shared wiki first and fall back to the chat's own pages, so
nothing filed earlier is stranded and nothing needs migrating.

Which of the two a page lands in is decided by who decided:

- the owner asked to save it, or approved a suggestion → the shared wiki
- the assistant filed it on its own → that chat's pages

That is why `wiki_save`, `wiki_archive` and `wiki_capture_documents` ask before writing,
including when PiPi is the one proposing. A page everyone can read should be a decision
somebody made rather than a side effect of a conversation.

Three layers on disk, under `data/pipi-brain/`:

```text
raw/<topic>/YYYY-MM-DD-<slug>-<hash8>.md   immutable sources, never edited
wiki/<topic>/<article>.md                  compiled pages the assistant owns
wiki/index.md                              generated catalogue
wiki/log.md                                append-only history of every ingest, query, lint
notebook/daily/YYYY-MM-DD.md               working notes, before anything is canonical
indexes/sqlite.db                          derived index — deletable, rebuilt from the files
```

Markdown is the source of truth. The SQLite index is a cache: delete it and
`rebuildBrainIndex()` reconstructs it byte-for-byte from the files, which is what lets the
wiki be an ordinary git repo with ordinary history.

Three operations:

- **Save.** `wiki_save` writes a page into the shared wiki and `wiki_archive` files an answer
  there. `wiki_capture_documents` is the bulk intake: hand it a batch of already-converted
  documents — text extracted from PDFs, an exported folder of notes — and one confirmation
  covers the lot. Large documents are split deterministically and captured atomically as
  model-safe source parts; part identity prevents repeated paragraphs from being lost, while
  an unchanged resubmission is still reported once at document level. Conversion itself stays
  outside the runtime, which has to fit on a Pi.
- **Ingest.** `brain_capture` files a source into the current chat's `raw/` and queues it —
  long chat captures use the same atomic split as document intake. A background job then triages it against the index on the cheap model and, if it
  carries material, compiles it on the stronger model: pages are written or merged, affected
  pages are patched section by section, and the outcome is appended to `log.md`. The whole
  model plan is validated before an atomic batch write, and every cascade records the raw
  source it came from. A missing page H1 is repaired mechanically; other malformed model
  output retries up to three times with an escaped JSON validation error in the next prompt.
  Network resets, timeouts, 429s and transient 5xx responses stay queued without consuming a
  model-output attempt; deterministic visibility, storage and database errors fail once. Wiki
  paths reject control characters. An unusable cascade target is logged and
  skipped without discarding valid pages. An owner can explicitly re-queue a terminal failure
  with `wiki_retry_source`. Sources that add nothing
  get the `No material` disposition and stop there.
- **Query.** `wiki_search` and `wiki_answer` search the index and full text and answer with
  validated citations to pages the answer actually used. Relevance ranks are compared only
  inside the index that produced them; result slots are reserved for both shared and chat-local
  hits (5 + 3 at the default limit) before unused slots are filled.
  `wiki_archive` files a good answer back as a snapshot page, so explorations
  compound instead of disappearing into chat history. A capped `[WIKI]` block of index rows —
  never page bodies — also rides along in ordinary turns beside the memory blocks.
- **Lint.** `wiki_lint` runs on the memory-sprint cadence. It repairs index entries and broken
  links, verifies that every number, date, and quote on a page still appears in the raw source
  it links, and reports contradictions across linked, same-topic, and same-source pages,
  plus orphans, missing status blocks, and stale archives.
  Bookkeeping is fixed automatically; facts are only ever reported.

Two properties worth knowing about:

- **Contradictions are annotated, never overwritten.** A superseded claim keeps its place under
  a `> **Status: Outdated** (date)` or `> **Status: Disputed**` block. The wiki never quietly
  changes its mind.
- **Nothing reaches the shared wiki on its own.** A fact disclosed privately stays in scoped
  memory and in its own chat's pages; it becomes shared only when the owner says so. Memory is
  untouched by any of this: it stays per person and per chat.

Conventions live in `src/brain/schema.md` — the schema layer — with page templates beside it.
A space can replace it with its own version through a grounding override, without a code change.

### Artifacts

Artifacts are durable, structured documents attached to a space. They are useful when the assistant should keep working on something across many turns instead of improvising from scratch every time.

Supported kinds:

- `plan`
- `walkthrough`
- `task_list`
- `code`
- `diff`
- `logs`
- `review`
- `handoff`

Useful behavior:

- active `plan` and `task_list` artifacts are injected back into prompt context
- older artifacts of the same rotating kind are archived automatically
- artifact writes are scoped to the current space, so cross-space edits do not leak
- `artifacts_copy_to_space` copies an artifact to another space for cross-project coordination; `artifacts_list_other_space` lists artifacts in a different space (read-only)
- long plans, research notes, reports, decision memos, meeting notes, simple kanban boards, and premium day-planning visual dashboards (`agent_plan`) can be rendered as HTML pages with `html_artifact_create`
- the `office` pack can draft a shareable kanban board with `office_kanban_board`, then publish it as a `kanban_board` HTML artifact
- `task_board_generate` creates a stable-URL task board page that auto-refreshes every 60 seconds; the board is also regenerated automatically when tasks are created, paused, resumed, or cancelled
- if `PIPI_PUBLIC_BASE_URL` is set, HTML artifacts are returned as public links; otherwise Telegram falls back to attaching the `.html` file to the chat


### Timeline And Journal

The runtime also keeps a timeline of structured events per space. From that, PiPi derives daily `journal_day` artifacts automatically.

Useful commands:

- `/today`
- `/yesterday`
- `/week`

This is handy for continuity without dumping raw transcript sludge back into the prompt.

### Safe Tool Execution

Riskier pack tools can run through `sandboxd`, an isolated Docker-backed runner. That keeps tool execution and file operations away from the host process while still letting the assistant do real work.

Two risky action classes currently require explicit consent:

- `browse_web`
- `deep_research`

Consent is intentionally KISS:

- one pending approval per `space + user + action class`
- a natural `да` or `yes` only resolves when exactly one approval is pending
- when more than one is pending, use `/approve <action>` or `/deny <action>`

### Skills

The runtime includes a shared skill layer. Packs decide which of these are enabled in practice.

Organization and follow-through:

- `todos`
- `reminders`
- `tasks`
- `rituals`
- `projects`

Context and recall:

- `memory`
- `history`
- `journal`
- `grounding`
- `members`
- `spaces`

Research and browsing:

- `browsing`
- `webrun`

Workspace and outputs:

- `workspace`
- `artifacts`
- `html_artifacts`
- `workflows`

Operator and improvement loop:

- `pipi_setup`
- `atelier`

## Architecture

```text
Telegram ─┐
Web/PWA  ─┼─▶ Transport Adapter ─▶ Message Gateway ─▶ Space ─▶ Agent
Discord  ─┤                             │                       │
WhatsApp ─┤                             ├── Pack                │
Gmail    ─┘                             ├── Grounding           │
                                        ├── Memory              │
                                        └── Skills / Tools      │
                                                                ▼
Telegram ◀─┐                                                 Outbox
Web/PWA  ◀─┴── Transport Adapter ◀── Delivery Worker ◀──────────┘

Optional sidecars:
  -> sandboxd
  -> Ollama
  -> Chromium CDP
```

Each inbound message takes one path, whatever carried it: normalize → drop replays → resolve the binding to a space → resolve the sender to a participant → check permissions → persist → run the agent. No transport has its own agent flow, and no transport SDK reaches past its own adapter — a test reads the source tree and fails if one does.

Key files:

- `src/index.ts`: bootstrap, transport registration, scheduler startup
- `src/api.ts`: HTTP server — web client, tool-log API, OAuth callback
- `src/transports/types.ts`: the narrow waist every transport translates into
- `src/transports/telegram/`: normalizer, renderer, capabilities, adapter
- `src/transports/web/`: the web transport's outbound half
- `src/gateway/message-gateway.ts`: the one inbound pipeline
- `src/gateway/binding-resolver.ts`: endpoint → space
- `src/gateway/participant-resolver.ts`: external account → participant
- `src/gateway/outbox.ts` + `delivery-worker.ts`: durable outbound delivery
- `src/web/`: local accounts, sessions, HTTP routes, activity stream
- `src/core/agent-kernel.ts`: materializes the active pack and execution context
- `src/core/space-behavior.ts`: pins pack and grounding snapshots per space
- `src/core/context-composer.ts`: assembles prompt context with budgets and guards
- `src/core/brain-store.ts`: Brain Layer paths, scopes, and the derived index schema
- `src/core/brain-wiki.ts`: wiki pages, links, `index.md` projection, `log.md` append
- `src/core/brain-ingest.ts`: source capture, triage, compilation, cascade
- `src/core/brain-query.ts`: wiki search, answers, archiving, the `[WIKI]` context block
- `src/core/brain-lint.ts`: index and link repair, evidence checks, judgement reports
- `src/brain/schema.md`: the wiki's schema layer, overridable per space
- `src/core/llm.ts`: provider-neutral orchestration and tool loop
- `src/core/llm-gateway.ts`: OpenRouter inference bus and direct provider adapters
- `src/core/pack-loader.ts`: loads installable packs from disk
- `src/core/runtime-backup.ts`: full runtime restore points and manifests
- `src/db.ts`: SQLite schema and persistence
- `src/sandboxd.ts`: isolated tool execution service
- `src/observability.ts`: OpenTelemetry bootstrap and metrics helpers

## Model Runtime And Observability

Model setup:

- `OpenRouter` is the default text inference bus; `LLM_PROVIDER=openai|anthropic|gemini` bypasses it with that provider's direct API
- Turns with tools and image analysis default to direct Gemini alongside OpenRouter text, or follow an explicitly selected direct text provider; native grounding defaults to Gemini independently
- Tools, vision, and search can each be routed through OpenRouter explicitly for model experiments; search supports only Gemini or OpenRouter
- The chat runtime now supports an `executor + advisor` pattern:
  the executor handles the full turn, and can consult a stronger advisor model on demand for difficult planning forks
- Existing local Ollama classification and simple replies remain local; pure cloud text can fall back to Ollama. Native tool turns keep their selected provider through retries and finalization

Useful env vars:

- `LLM_PROVIDER` (default `openrouter`)
- `OPENROUTER_API_KEY` (or the selected direct provider's key)
- `LLM_EXECUTOR_MODEL`
- `LLM_ADVISOR_MODEL`
- `LLM_TOOLS_PROVIDER` and `LLM_TOOLS_MODEL` (route for turns exposing tools)
- `LLM_VISION_PROVIDER` and `LLM_VISION_MODEL` (route for image analysis)
- `LLM_SEARCH_PROVIDER` and `LLM_SEARCH_MODEL` (Gemini native grounding by default; OpenRouter search is an explicit alternative)
- `PIPI_ADVISOR_ENABLED`
- `PIPI_ADVISOR_MAX_CALLS_PER_TURN`
- `OLLAMA_URL`
- `OLLAMA_MODEL`
- `PIPI_LOCAL_ROUTING_ENABLED` (defaults to `true`; safe fallback routes uncertain messages to the selected cloud provider)

Existing Gemini-only installs must explicitly set `LLM_PROVIDER=gemini` to keep direct inference, or add an OpenRouter key for text while retaining Gemini for native capabilities. Tools and vision inherit `LLM_EXECUTOR_MODEL` when they use the text provider; a capability moved to another provider gets that provider's default unless its own model is set. Gemini model aliases remain supported on Gemini routes, with corresponding `LLM_*_MODEL` settings taking precedence. Merely finding a Gemini key never changes the text route. Startup requires the selected text key; the doctor warns separately about missing tools, vision, and grounding credentials.

See [LLM Gateway configuration and migration](docs/llm-gateway.md) for provider keys, model examples, search and cost-accounting limits.

## Addons

An addon is a capability the runtime does not need: it ships in the repo, costs nothing until you turn it on, and can be deleted without anything else noticing.

| Addon | What it does | Turned on by |
| --- | --- | --- |
| [Voice calls](docs/addons.md) | Delegates an outbound phone call to a voice agent — bookings, appointments, checking a fact, relaying a message — and returns a structured result | `pnpm add retell-sdk`, provider env vars, and the `phone` capability in your pack |
| [Store shopping](docs/addons.md#store-shopping) | Compares offers and prepares a priced cart. The user completes checkout with the merchant. | Enable `store_shopping` in the pack. Set `PIPI_DEMO_SHOPPING=1` to try the two offline demo stores. |
| [Home Assistant](docs/home-assistant/README.md) | Delegates allowlisted smart-home reads and physical actions to a bounded family subagent on the local network | A dedicated non-admin token, exact entity allowlists, the Jeeves `home_operator`, and one-time owner approval for each action |

Voice calls are also the repo's worked example of a **subagent**: a delegate that runs where the orchestrator cannot watch it, briefed with a task contract and answering with a result contract. [docs/addons.md](docs/addons.md) walks through the pattern — including why it refuses to place a call when you have not said what should happen if the goal turns out to be impossible.

Three gates stand between an addon and doing anything: the pack must enable the capability, the provider must be configured, and the owner must approve the individual action. All three are shut by default.

### Home Assistant on the same Raspberry Pi

Jeeves delegates an explicit smart-home request to the bounded `home_operator` family member. The
subagent can discover and read only exact allowlisted entities. Physical control is limited to
`turn_on`, `turn_off`, and light brightness, and every exact action needs one-time confirmation from
the host owner.

Create a dedicated non-admin Home Assistant user and long-lived access token, then configure Open
PiPi privately — never paste the token into chat:

```dotenv
HOME_ASSISTANT_URL=http://127.0.0.1:8123
HOME_ASSISTANT_TOKEN=...
HOME_ASSISTANT_READ_ENTITIES=sensor.hall_temperature,sensor.living_room_humidity
HOME_ASSISTANT_CONTROL_ENTITIES=light.kitchen,switch.coffee
```

For a native install on the same Pi, loopback is normally correct. From a container, use a private
Home Assistant service name or LAN address reachable from that container; its own `127.0.0.1` is not
the Pi host. Do not expose port 8123 directly to the internet.

Validate the secret-safe configuration with `pnpm setup:check -- --json`, restart Open PiPi, and run
`/pack mutate jeeves` once in existing Jeeves spaces so their pinned pack snapshot gains
`home_operator`. Start with a read such as “what is the hall temperature?” before approving a
control action. The complete threat model, entity restrictions, Docker note, and troubleshooting
steps are in [the Home Assistant integration guide](docs/home-assistant/README.md).

### Cost, and the daily limit that stops it

Every model call is recorded with its token counts and a cost, attributed to the space whose turn it was. Local `Ollama` calls are recorded at zero rather than priced by guess.

**There is a hard daily ceiling, and it is not advisory.** When the day's spend crosses `PIPI_DAILY_COST_LIMIT_USD` (default `$3.00`), the killswitch trips and the assistant stops answering until it is cleared. This is deliberate — a runaway loop on a metered API is the failure mode most likely to cost real money — but it will surprise you if you do not know it is there. Raise it if $3 is the wrong number for you:

```dotenv
PIPI_DAILY_COST_LIMIT_USD=25
```

Where to see the spend:

- the dashboard's **Overview**, broken down by model and by space, with today's total against the limit
- `/status` in Telegram, for the day's total

Work that belongs to no conversation — background passes, local triage, and anything recorded before per-space accounting existed — is reported as **unattributed** rather than folded into some space's bill.

OpenRouter-reported cost is used when available. Direct routes use estimates in [`src/db.ts`](src/db.ts). Unknown prices are stored as unpriced calls and surfaced in the dashboard and `/status`; spend totals and the daily ceiling exclude that unknown spend. Prices are applied at write time, so changing the table does not rewrite history.

OpenTelemetry is opt-in. It starts only if one of the OTLP env vars is configured:

- `OTEL_EXPORTER_OTLP_ENDPOINT`
- `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`
- `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`

Useful related vars:

- `OTEL_EXPORTER_OTLP_HEADERS`
- `OTEL_METRIC_EXPORT_INTERVAL`
- `OTEL_DIAGNOSTIC_LOG_LEVEL`
- `OTEL_ENABLED=false`

The runtime instruments HTTP/Express work plus domain spans around routing, LLM calls, and tool execution.

### Read-only Tool Logs API

If you want to inspect tool calls over HTTP, enable the small read-only API:

```dotenv
PIPI_API_HOST=127.0.0.1
PIPI_API_PORT=3101
PIPI_API_TOKEN=change-me
```

Security note:

- this API exposes tool args, result payloads, and errors
- bind it to localhost unless you intentionally proxy it
- bearer auth is required for every `/api/*` route

Available routes:

- `GET /health` — unauthenticated liveness probe
- `GET /api/tool-logs` — paginated log query with filters and summary
- `GET /api/tool-logs/:id` — fetch one full log row including `args_json` and `result_text`

Auth:

```bash
Authorization: Bearer <PIPI_API_TOKEN>
```

Supported query params for `GET /api/tool-logs`:

- `space_id`
- `task_id`
- `tool_name`
- `status`
- `q` — substring search across tool name, args, result, and error
- `started_after`
- `started_before`
- `limit` — defaults to `50`, capped at `200`
- `offset`

Example:

```bash
curl -H "Authorization: Bearer $PIPI_API_TOKEN" \
  "http://127.0.0.1:3101/api/tool-logs?tool_name=browse_web&status=error&limit=20"
```

Response shape:

- `filters` — normalized filters actually applied
- `page` — `total`, `limit`, `offset`, `has_more`
- `summary` — aggregate counts by status and top tools
- `items` — matching rows from `tool_logs`

### Google Docs And Sheets OAuth

The `office` pack can read private Google Docs and read/write Google Sheets when a Telegram owner connects Google Drive for that space.

Setup:

1. In Google Cloud Console, create an OAuth 2.0 client of type `Web application`.
2. Enable the Google Drive API, Google Docs API, and Google Sheets API.
3. Add your public callback URL as an authorized redirect URI, for example `https://yourserver.example.com/oauth/google/callback`.
4. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_OAUTH_REDIRECT_URI` in `.env`.
5. In Telegram, run `/gdrive auth` from the target space and approve access.

The OAuth callback is intentionally public so Google can redirect to it, but it uses a short-lived one-time state nonce stored in SQLite. Tool access stays scoped per space.

## Config Cheat Sheet

### Core Runtime

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Primary Telegram bot token |
| `LLM_PROVIDER` | Text provider: `openrouter` (default), `openai`, `anthropic`, or `gemini` |
| `OPENROUTER_API_KEY` | Default text inference bus key |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | Keys for direct text or capability routes; Gemini powers the default tools, vision, and grounding routes |
| `LLM_EXECUTOR_MODEL` | Text executor; also the default for tools/vision when they use the same provider (OpenRouter default: `google/gemini-2.5-flash`) |
| `LLM_ADVISOR_MODEL` | Internal advisor (OpenRouter default: `anthropic/claude-sonnet-4.6`) |
| `LLM_HEARTBEAT_PROVIDER` / `LLM_HEARTBEAT_MODEL` | Optional installation default for scheduled reviews. Set both together. A chat can override or restore this default. With no override, heartbeat inherits the tools route. |
| `LLM_HEARTBEAT_PROTOCOL` | `chat` or `decisions`. Bison 31B and Liquid d1.3 Ultra select OpenRouter Decisions automatically. |
| `LLM_TOOLS_PROVIDER` / `LLM_TOOLS_MODEL` | Turns with tools: Gemini direct alongside OpenRouter text, otherwise the text provider; OpenRouter is an explicit option |
| `LLM_VISION_PROVIDER` / `LLM_VISION_MODEL` | Image analysis: same default provider rule as tools; OpenRouter is an explicit option; choose an image-capable model |
| `LLM_SEARCH_PROVIDER` / `LLM_SEARCH_MODEL` | Gemini native grounding by default, or explicit OpenRouter web search |
| `PIPI_ADVISOR_ENABLED` | Enables the internal advisor consultation tool for the executor |
| `PIPI_ADVISOR_MAX_CALLS_PER_TURN` | Hard cap on advisor consultations during one user turn |
| `PIPI_LOCAL_ROUTING_ENABLED` | Uses a fast local classifier for ambiguous routing and relevance-based group participation |
| `PIPI_DAILY_COST_LIMIT_USD` | Spend per day before the killswitch trips and the assistant stops answering (default `3.00`) |
| `OWNER_TG_IDS` | Comma-separated Telegram owner IDs |
| `OWNER_IDENTITIES` | Comma-separated channel-qualified owner IDs |
| `BOT_DISPLAY_NAME` | Name the assistant introduces itself with (default: `PiPi`) |
| `BOT_NAME_ALIASES` | Extra comma-separated group-mention names on top of the defaults |
| `HOUSEHOLD_CHAT_ID` | Optional primary Telegram group anchor |
| `BOOTSTRAP_OWNER_MODE` | Temporary first-run fail-open mode |
| `BOOTSTRAP_PACK` | Default assistant pack ID from bootstrap |
| `BOOTSTRAP_GROUNDING` | Default grounding ID from bootstrap |
| `DATA_DIR` | SQLite and runtime data directory |
| `TZ` | Scheduler and date formatting timezone |
| `PIPI_PLATFORM` | Runtime profile: `auto`, `raspberry_pi`, `generic` |

### Optional Read-only API

| Variable | Purpose |
| --- | --- |
| `PIPI_API_HOST` | Bind host for the read-only API (recommended: `127.0.0.1`) |
| `PIPI_API_PORT` | Enables the read-only API when set to a port greater than `0` |
| `PIPI_API_TOKEN` | Bearer token required for `/api/*` requests |
| `PIPI_PUBLIC_BASE_URL` | Optional public base URL for shareable `/html/*` and `/briefs/*` pages; without it, Telegram receives HTML files as attachments |

### Local Web Client

| Variable | Purpose |
| --- | --- |
| `PIPI_WEB_ENABLED` | Serves the web client and its API. Off unless set to `true` |
| `PIPI_WEB_HOST` | Bind host (default `127.0.0.1`). Binding wider requires an account to exist first, or startup refuses |
| `PIPI_WEB_PORT` | Port for the web client (default `3000`) |
| `PIPI_WEB_PASSWORD` | Read by `pnpm web:account` when creating or re-passwording an account, so it stays out of shell history |

### Google Docs And Sheets OAuth

| Variable | Purpose |
| --- | --- |
| `GOOGLE_CLIENT_ID` | OAuth 2.0 Web application client ID |
| `GOOGLE_CLIENT_SECRET` | OAuth 2.0 Web application client secret |
| `GOOGLE_OAUTH_REDIRECT_URI` | Public callback URL, usually `https://<host>/oauth/google/callback` |

### Transport Adapters

| Variable | Purpose |
| --- | --- |
| `WHATSAPP_ENABLED` | Enable WhatsApp adapter |
| `WHATSAPP_PRIMARY_GROUP_JID` | Optional WhatsApp primary group |
| `DISCORD_BOT_TOKEN` | Discord bot token |
| `DISCORD_CHANNEL_ID` | Primary Discord channel |
| `CONCIERGE_SMTP_HOST` | SMTP host for Gmail mode |
| `CONCIERGE_SMTP_PORT` | SMTP port |
| `CONCIERGE_SMTP_USER` | SMTP username / mailbox |
| `CONCIERGE_SMTP_PASS` | SMTP password / app password |
| `CONCIERGE_FROM_NAME` | Display name for outbound email |
| `GMAIL_IMAP_HOST` | IMAP host |
| `GMAIL_IMAP_PORT` | IMAP port |
| `GMAIL_IMAP_USER` | IMAP username |
| `GMAIL_IMAP_PASS` | IMAP password / app password |
| `GMAIL_IMAP_POLL_MS` | IMAP poll cadence |

### Sandbox, Browser, And Other Advanced Knobs

Most setups can ignore these until they need them:

- `SANDBOXD_URL`
- `SANDBOXD_TOKEN`
- `SANDBOX_PACK_PROJECT_ROOT`
- `SANDBOX_WORKSPACE_ROOT`
- `SANDBOX_WORKSPACE_CONTAINER_ROOT`
- `SANDBOXD_ALLOWED_IMAGES`
- `SANDBOXD_MAX_IN_FLIGHT`
- `SANDBOXD_MAX_TIMEOUT_MS`
- `SANDBOXD_MAX_MEMORY_MB`
- `SANDBOXD_MAX_TMPFS_MB`
- `SANDBOXD_MAX_CPU_LIMIT`
- `CHROMIUM_CDP_URL`

## Backups, Restore Points, And Recovery

Open PiPi treats `DATA_DIR` as the canonical runtime state. If you want continuity, that directory is the thing to protect.

What lives there:

- SQLite data
- channel auth state such as WhatsApp sessions
- per-space pack + grounding snapshots
- restore points in `DATA_DIR/backups/*`

How restore points work:

- scheduled and manual restore points save the full runtime payload, not just the database
- each restore point includes a manifest with version, counts, file hashes, and warnings
- a `latest healthy restore point` is created on successful startup so there is always one boring, sensible place to roll back to
- restoring into the live `DATA_DIR` automatically creates a `pre_restore` backup first

Useful operator flows:

- `pipi_backup_status`: inspect the latest restore point and latest healthy restore point
- `pipi_backup_now`: create a manual restore point from inside the assistant

Useful shell commands:

```bash
pnpm backup:restore latest-healthy --force
pnpm backup:restore latest --force
pnpm backup:restore backup-2026-04-02T03-12-00-000Z --target-dir ./data-restored
```

Practical notes:

- if your `DB_PATH` points outside `DATA_DIR`, PiPi still backs it up, but restore places it under `__external_db/` inside the payload
- copying `DATA_DIR/backups/<backup-id>` off the machine gives you a portable recovery pack for server moves or dead-box days
- a backup on the same dead box is mostly a memoir, so off-device copies are still the grown-up move

## Development

Package-manager hygiene:

- use `pnpm` in this repo, not `npm`
- if you previously installed with `npm`, wipe `node_modules` before reinstalling with `pnpm`
- keep `pnpm-lock.yaml` as the single lockfile
- use `pnpm install --no-optional` only for lean Telegram-only runtime installs
- for development and CI-like local verification, prefer the full `pnpm install`

Useful scripts:

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start local development runtime |
| `pnpm build` | Compile TypeScript and copy packs / groundings |
| `pnpm typecheck` | TypeScript validation |
| `pnpm lint` | ESLint |
| `pnpm lint:fix` | ESLint autofix |
| `pnpm format` | Prettier write |
| `pnpm format:check` | Prettier check |
| `pnpm test` | Full Vitest suite |
| `pnpm test:coverage` | Coverage run |
| `pnpm test:smoke` | Smoke flow |
| `pnpm test:evaluator` | Minimal operational evaluator |
| `pnpm test:watch` | Watch mode |
| `pnpm verify` | Complete local quality gate |
| `pnpm release:check` | Quality gate plus moderate-or-higher production dependency audit |
| `pnpm bootstrap` | Description to grounding bootstrap flow |
| `pnpm content:check` | Validate installable packs and groundings |
| `pnpm content:new` | Scaffold a pack or grounding without overwriting content |
| `pnpm setup` | Guided local AI, Telegram, and owner setup |
| `pnpm setup:check` | Read-only first-run and configuration diagnostics |
| `pnpm backup:restore` | Restore a runtime backup by id, path, `latest`, or `latest-healthy` |

### Dependency security checks

CI and `pnpm release:check` fail on production dependency advisories rated moderate or higher. To run only the audit, use `pnpm audit --prod --audit-level=moderate`.

The dependency overrides require patched `qs` 6.16.0+ for HTTP query/body parsing and `music-metadata` 11.16.0+ for the optional WhatsApp adapter's media parsing. Keep `package.json` and `pnpm-lock.yaml` together when updating these constraints, install with `pnpm install --frozen-lockfile`, and rerun `pnpm verify` and the audit. A passing audit reflects the advisories known at the time of the check.

## Current Direction

The repo is intentionally moving toward:

- one shared assistant kernel
- one shared space model
- multiple channel adapters with different UX depth
- packs as the swap-in product layer
- artifacts and journal as first-class continuity tools

The bias is toward clarity and hackability, not toward preserving every abstraction forever.

## Contributing

Contributions are welcome:

- read [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and expectations
- read [RELEASING.md](RELEASING.md) before creating a release
- check issues labeled `good first issue` for approachable starting points
- report vulnerabilities privately via [SECURITY.md](SECURITY.md), not in public issues
- be kind; the [Code of Conduct](CODE_OF_CONDUCT.md) applies everywhere in this repo

Before opening a PR, run `pnpm verify` — CI enforces the same quality gates.

## License

MIT
