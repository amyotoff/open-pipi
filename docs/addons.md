# Addons, and how to write a subagent

An **addon** is a capability the runtime does not need. It ships in the repo, costs nothing until
someone turns it on, and can be removed without anything else noticing.

A **subagent** is a delegate: an agent the orchestrator hands a job to and cannot supervise while it
runs. It gets a task contract going in and returns a result contract coming out.

The voice-calls addon is both, which is why it is the worked example here. Everything below is real
code you can read: [`src/addons/voice-calls/`](../src/addons/voice-calls/) and
[`phone.skill.ts`](../src/addons/voice-calls/phone.skill.ts).

---

## Part 1 — What makes something an addon

Three gates must open before the provider places a call:

| Gate | Where it lives | Closed by default? |
| --- | --- | --- |
| The pack must enable the capability | `enabled_capabilities` in the pack's `skills.md` | Yes — no built-in pack lists `phone` |
| The provider must be configured | environment variables | Yes — no defaults |
| The owner must approve the action | `toolMeta.approval: 'explicit'` | Yes — per call |

None of these required a change to Core. That is the test of whether something is genuinely an
addon: if wiring it up meant editing the gateway, the router, or the agent loop, it is a feature
wearing an addon's clothes.

### Cost nothing when switched off

The voice addon has **no dependency entry at all**. Its SDK is loaded through a variable specifier
so that TypeScript does not resolve it either:

```ts
const moduleName = 'retell-sdk';
const imported: any = await import(moduleName);
```

An install that never makes a phone call does not carry a telephony SDK and does not fail to
typecheck for lacking one. Anyone turning calling on runs `pnpm add retell-sdk` themselves.

The trade is real and worth naming: you lose the SDK's types. For a module this thin — create a
call, poll for the result — that is a fair price for not taxing every other install.

### Register lazily

```ts
registerRetellProvider();          // called on first use, not at boot
const provider = getVoiceProvider();
```

Registering at import time means an unconfigured install still pays to load the module. Registering
on first use means it is only touched by someone who actually asked for it.

---

## Part 2 — What makes something a subagent

A subagent is not "an LLM call inside a tool". The distinguishing property is **you cannot watch
it**. A phone call happens at conversational speed with a stranger on the line; by the time the
orchestrator could react, the delegate has already answered.

That single constraint produces the whole design.

### The task contract: say everything up front

You get one chance to brief the delegate. [`CallTaskPayload`](../src/addons/voice-calls/types.ts)
has four permission fields, in two pairs:

| Field | Question it answers |
| --- | --- |
| `allowed_actions` | What may it do? |
| `decision_rights` | How far may it go on its own — budgets, ranges, fees? |
| `forbidden_actions` | What must it never do? |
| `hard_blockers` | Which lines hold regardless of how the conversation goes? |

**Both pairs are load-bearing.** A delegate given only permissions and no limits will be asked
something nobody anticipated, and it will improvise. Improvising on someone's behalf is how
commitments get made that nobody authorized.

`fallbacks` matters for the same reason, which is why the skill *refuses to place a call without
one*:

```ts
if (fallbacks.length === 0) {
    return '[TOOL_RESULT] Give at least one fallback — what should the agent do if the goal turns out to be impossible?';
}
```

A caller who has not thought about failure is exactly the caller whose call goes wrong.

### Guardrails the caller cannot remove

Some rules are not defaults. In
[`prompt-builder.ts`](../src/addons/voice-calls/prompt-builder.ts) the global guardrails are
appended **after** the caller's own restrictions, so supplying `forbidden_actions` adds to them and
never replaces them:

```ts
forbidden_actions: bullets([...payload.forbidden_actions, guardrails.forbidden]),
```

There is a test for exactly this, because it is the kind of thing a later refactor quietly breaks.

### The result contract: structure, not prose

The delegate returns [`CallResultContract`](../src/addons/voice-calls/types.ts) — not a transcript.
A transcript makes the orchestrator read a conversation it did not have and draw its own
conclusions, which is a second place for the answer to be wrong.

Two details worth copying:

**Normalise the vocabulary.** A booking says `booked`, a relay says `delivered`. Callers branching
on the result should not have to know which word this task type happens to use, so both become
`completed`.

**Report uncertainty honestly.** When only a summary came back and no structured fields, the
extractor says so and lowers `confidence` rather than inventing structure:

```ts
facts_collected: {},
confidence: successful ? 0.7 : 0.3,
```

A subagent that always sounds certain is worse than one that admits when it is guessing.

### Distinguish "did not work" from "cannot tell"

A normal hangup with nothing extracted is `partial`, **not** `failed`:

```ts
if (reason.includes('hangup') || reason.includes('transfer')) return 'partial';
```

The conversation did happen. Calling it a failure sends someone to redial a call that already went
through — and the person on the other end gets phoned twice about the same thing.

---

## Part 3 — Turning voice calls on

### 1. Install the SDK

```bash
pnpm add retell-sdk
```

### 2. Configure a provider

```dotenv
RETELL_API_KEY=
RETELL_AGENT_ID=
RETELL_FROM_NUMBER=+31000000000
```

You need a Retell account with one outbound agent, and a phone number — Retell can supply one, or
you can bring your own carrier over SIP. The agent's prompt lives in Retell's dashboard and should
reference the variables the addon injects: `{{goal}}`, `{{contact_name}}`, `{{must_collect}}`,
`{{allowed_actions}}`, `{{forbidden_actions}}`, `{{fallback}}`, `{{language_directive}}`,
`{{result_contract}}`.

### 3. Enable the capability in a pack

In your pack's `skills.md` frontmatter:

```json
{ "enabled_capabilities": ["phone"] }
```

The tool becomes available only when the pack includes it and the provider has local configuration. The SDK is still loaded only after approval.

### 4. Check it is on

Ask the assistant to prepare a call. Review the recipient, purpose, details, fallback and authority before you approve.
An install without provider configuration or with a zero daily call limit does not offer the phone tool.

### What it costs, and what stops it

Per-minute, on someone else's meter. Retell bills by the minute at a rate that depends on the model
and voice; a carrier number is typically a small monthly fee on top. The dashboard's Budget block
does **not** track this — it counts the assistant's own model spend, not the telephony provider's.

Because the runtime cannot see that meter, the ceiling here is a **count**, not a cost:

```dotenv
PIPI_DAILY_CALL_LIMIT=10          # 0 switches calling off entirely
PIPI_CALL_ALLOWED_COUNTRIES=39,31 # empty means anywhere
```

A call is counted **before** it is dialled, so an attempt that hangs or throws still spends its
slot. Undercounting would let a crash loop dial without bound, which is the case the limit exists
for. A nonsensical limit keeps the default rather than removing it.

### What the owner is asked

Approval prompts name the arguments that change the decision, so the question is about *this* call:

> placing a real phone call to a third party on your behalf — phone: +39…, contact_name: Trattoria da Bruno, goal: Book a table for two

A tool declares which arguments matter via `approval_detail_fields`. Without it the owner is asked
to approve a *category* of action, which is not a decision anyone can make.

Approval is bound to the exact normalized brief, including its limits and fallback. An approval resumes
that stored brief and is consumed after one execution. A different or repeated call requires its own approval.

---

## Store shopping

The local list (`shopping_*`) works without a store and preserves the existing list commands.
`store_shopping` is a distinct capability for finding store offers and preparing checkout.
For a local simulation, include `store_shopping` in your pack's `skills.md` and set
`PIPI_DEMO_SHOPPING=1`. Its two offline fixtures quote EUR and GBP, with different terms,
availability and fees. The sample links point to reserved example domains. The module
prepares a priced cart and hands back a checkout link. The user completes checkout when
a real store adapter is supplied. Neither the fixture nor the module submits an order or pays.

---

## Writing your own

The shape generalises to anything you delegate and cannot supervise: a long research run, a
document pipeline, a negotiation over email.

1. **Write the two contracts first.** What does the delegate need to know, and what must it come
   back with? If you cannot write the result contract, you do not yet know what you are delegating.
2. **List what it may not do,** not only what it may.
3. **Force a fallback.** Refuse the job if the caller has not said what failure looks like.
4. **Put the non-negotiable rules where the caller cannot reach them.**
5. **Return typed structure,** and be honest in it about what you could not determine.
6. **Gate it three ways** — capability, configuration, approval — so it is off unless wanted.

The telephony in this example is incidental. The contracts are the point.
