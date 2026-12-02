# Surface core: one set of rules for Web, Phone and Telegram

- Date: 2026-12-01
- Decided by: the maintainer (D1–D3 below, breaking changes allowed, one PR)
- Fixes: N1, N3, N4, N5, N6, N7, N8, N9, N10, N16, W1, W2, W3 (flows and gaps review, PR #71 round)

## Why

A person reaches the Bots through three surfaces: the web (DSH Web and the desktop app),
the phone app (relay plus `feed.ts`), and Telegram (`im/`, shared with the other IM
platforms). Today each surface carries its own copy of the Bot's rules:

- **Steer or queue** is decided three ways: the phone queues, Telegram steers, group
  threads never cut (N10). A Telegram message steered into a turn started elsewhere gets
  no Telegram reply (N1).
- **Whether a card is still open** is guessed by each surface: Telegram diffs the store
  after every save, the web polls, the phone never finds out. So Telegram board-ask
  buttons stay live after an answer on web or phone (N6), a phone notification stays
  after an answer elsewhere (N9), and a board thread answer from phone or Telegram lands
  top-level (N7).
- **Whether to push** is decided by the phone and by Telegram separately, so every reply
  and question arrives twice (N8), and Telegram typing shows in the wrong topic (N16).
- **Threads** exist on the web only: Telegram flattens them (N5), the phone is notified
  but cannot show them (N4), late replies and resumes leak into the main room (N3).
- **The web learns about changes by polling** (W1–W3).

The IM layer already shows the fix one level down: the platform files under
`im/platforms/` only translate, and every IM rule lives once in `im/index.ts`. This plan
applies the same shape one level up, so IM, the phone and the web share one core.

## Shape

Layers, top to bottom. Commands go down, events come back up.

| Layer | Owns | Never |
|---|---|---|
| Surfaces | Web, phone app, Telegram | – |
| Adapters (one per surface) | platform input → command; event → platform output; platform ids ↔ chat ids; formatting, limits, buttons vs numbers, rate limits, outbox | decide steer or queue, whether to push, or whether a card is open |
| Application | the commands below, the send policy, the delivery router, per-surface read models | know which platform it talks to |
| Domain | Bot, Chat (own, group, card thread), Thread, Card with its lifecycle, Turn | do I/O |
| Infrastructure (unchanged) | DSH Sessions (the log), `state.json` store, in-process event bus grown from `feed.ts`, relay/SSE, Bot API outbox | – |

Dependency rule: adapters depend on the core and never on each other. The core knows
nothing about surfaces. DSH is used through its plugin APIs only.

The test for where a rule goes: if two surfaces should behave the same way, it is in the
core. If it is about how a platform shows or sends something, it is in the adapter.

### Commands

DS Bot-owned surface actions go through these commands. The native DSH web composer
and Stop control continue to use DSH's Session endpoints. The pinned Harness exposes
no documented plugin hook to route those two actions through DS Bot.

| Command | Carries |
|---|---|
| `SendMessage` | chat, content, intent (`steer`, `queue`, `auto`), origin surface |
| `AnswerCard` | card id, answer, origin surface |
| `DismissCard` | card id, origin surface |
| `StopTurn` | chat |

`AnswerCard` checks the card is open and changes its state in one synchronous step (no
`await` between the check and the change), so when two surfaces answer the same card the
first wins and the second gets "already closed".

### Events

The only way a surface learns anything. Every surface gets the same events; the delivery
router marks which one, if any, pushes.

| Event | When |
|---|---|
| `reply` | a turn ends with an answer |
| `step` | a turn makes visible progress (not the narration before a tool call) |
| `card.open` | a Bot asks, shows a form, asks for approval, or a board ask is posted |
| `card.closed` | answered, dismissed, replied instead, expired, or removed; carries the outcome and the picked answer |
| `card.moved` | a card follows its Session on rollover |
| `thread.line` | a line lands in a group thread; carries thread id and root |
| `turn.state` | a Bot starts, waits or stops, per chat (and per thread) |

Events are published only after the save that caused them succeeds, and carry the store
revision. The bus grows from `feed.ts` (`publishFeed` / `subscribeFeed`); it stays in
process.

### Card lifecycle

One owner, one set of transitions, each transition one event:

```
open ──► answering ──► answered
  │──► dismissed
  │──► replied        (the user wrote a message instead)
  │──► expired
  │──► removed        (the Bot or chat went away)
  └──► moved ──► open (rollover)
```

Every card kind uses it: own-chat questions, approvals, group question cards, board asks.
Everything that closes a card today goes through it, so there is exactly one moment of
"this card closed".

### Read models

Each surface keeps the view it needs, built from a snapshot plus events:

- Web: sidebar, open cards, running work, thread counts. Replaces the `api/bot` polling
  loop with snapshot + subscription.
- Phone: Needs-you list, badge, which notifications are live.
- Telegram: card id ↔ message id, thread root ↔ message id.

They are in memory and rebuilt at boot from `state.json` and the Sessions. No read
database.

## Consistency

| Boundary | Atomic? | How it holds |
|---|---|---|
| One state write | yes | temp file then rename, saves in order, revision, file lock (unchanged) |
| Two surfaces answer one card | yes | synchronous check-and-transition, first wins |
| State and its event | not needed | publish after save; a crash drops the bus and every connection, reconnect takes a snapshot |
| State and the Bot's turn | no | questions, forms, and Board asks save the answer as `answering` before delivery. Boot retries unfinished delivery and uses the saved answer identity to avoid delivering it twice. Questions and forms reopen if queueing fails. After queueing, the running host retries persistence without queueing the answer again |
| State and a DSH approval | no | the approval decision settles the live Harness request. After a restart the request is gone, and Telegram reconciliation clears its stale buttons |
| State and Telegram | no | at boot the Telegram adapter compares its card → message map with the open cards and edits the leftovers |

## Decisions

- **D1, message while the Bot is busy.** In own chats and card threads, a message sent
  through `SendMessage` steers the running turn. The phone also offers "send after this turn"
  (intent `queue`). Groups keep steering only when busy (today's group rule). The reply
  to a steered message reaches the surface it came from, even when the turn started
  elsewhere (fixes N1).
- **D2, who gets the push.** Last used is tracked per Bot for own chats and card threads,
  and per room for group chats and their threads. With no prior surface use, pushes go
  to Phone. The setting offers Last used (default), Always phone, and Always Telegram.
  Questions and approvals always reach the phone too. Board asks always go to both the
  phone and Telegram's home chat or project topic. The chat that supplied the input
  receives its reply. The setting chooses the push, and the router skips it when that
  would duplicate delivery to the same surface.
- **D3, threads in Telegram.** A thread is a reply chain under its root message in the
  same chat or topic. A Telegram reply to any message of that chain is sent to the
  thread.
- Modular monolith, hexagonal inside. In-process bus, no broker. DSH Sessions stay the
  log, no event sourcing.
- Breaking, in one PR: the old per-surface paths are deleted in the same change, no
  compatibility layer, no pass-through. The host and the matching phone build ship
  together; the mobile `API_VERSION` goes up and older phone builds are refused.

## Build order inside the PR

One commit (or a few) per part. Each part deletes the old path it replaces.

1. **Commands and the send policy** (N1, N10). One `SendMessage` entry for DS Bot's web,
   phone and IM actions, one policy by chat kind. Remove the per-surface steer flags.
2. **Card lifecycle and its events** (N6, N7, N9). Every card kind and every close path
   goes through the lifecycle. Telegram stops diffing the store; the phone withdraws
   notifications on `card.closed`, and a chat's message notifications once the user writes
   in that chat on any surface; stale board-ask picks are refused. The phone's connection
   service survives a swipe from recents, so withdrawal keeps working in the background.
3. **Delivery router** (N8, N16). One place decides which surface pushes and where
   typing shows (the origin's chat or topic, the card's topic for card work). The phone
   stops pushing the narration before tool calls.
4. **Threads as events** (N3, N4, N5). Late replies, failures, progress and resume
   notices keep their thread. Telegram posts thread lines as a reply chain and maps
   replies back. The phone is not notified for lines it cannot show, the room does not
   show "running" for a thread-only round, and a thread notification opens the room at
   the root.
5. **Web reads from events** (W1–W3). Snapshot on connect plus subscription; the
   polling loop and the forever caches go.

## Tests

- Unit tests in `ds-bot/test/` for: the send policy per chat kind and surface; every
  card transition and the single `card.closed`; two answers racing; the router's push
  choice for each D2 setting; thread lines keeping their thread through late reply and
  resume; Telegram reply-chain mapping both ways; boot recovery for saved question,
  form, and Board answers and reconciliation of leftover Telegram buttons.
- Guard tests: no adapter imports another adapter; no adapter reads the store to decide
  steer, push or card state.
- Smoke test (`dev/bench.sh` + `dev/smoke.mjs`), since `index.js` and `src/host/` change.
