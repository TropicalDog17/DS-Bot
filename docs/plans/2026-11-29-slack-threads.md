# Slack-style threads for board cards and group chat

- Date: 2026-11-29

## Why

Long discussions on a board card or in a group chat flatten every follow-up into one linear timeline. Unrelated side topics crowd out active updates, and in a group chat every topic shares one member Session and one room-wide round lock, so one long job blocks unrelated follow-ups and mixes unrelated context.

Slack-style 1-level threads keep the main timeline scannable while moving follow-ups into focused threads on both board cards and group chats.

## Decided behavior

### Hybrid session model

- **Board cards share the card's existing DSH Session.** Each board card already has its own isolated thread Session (`card-threads.ts`); sub-threads on the same card discuss the same task, so sharing the card Session keeps full task context.
- **Group chat threads use lazy per-thread member Sessions.** A group hosts multiple independent topics at once. Each `(roomId, rootSeq, botId)` lazily creates a dedicated DSH Session on first call inside that thread (`room.threadSessions[rootSeq][botId]`), registered in `session-index.ts` (`GroupOwner.threadId`). This isolates context, lets one Bot run in parallel across threads and main chat, and avoids cross-steering.
- **No nested sub-threads.** Threads are strictly 1 level deep (a reply always references a root message).
- **No DSH patches.** Everything is built on DS Bot's board store, group ledger, `api/bot`, and right-side drawer.

### Board card threads (`ds-bot/src/board/`)

- Every note in `card.notes[]` carries a stable `id` (`n_<hex>`). Replies carry `threadId` pointing to their root note's `id`. Legacy notes without `id` stay top-level; replying to one mints and saves its `id`.
- Trimming at `THREAD_MAX` evicts the oldest top-level note together with all replies referencing it so no reply is orphaned.
- Pending replies are tracked per thread (`card.threadAwaiting[threadId]`) alongside `card.awaiting` for main card chat. `mirror()` matches `heard` request ids to route Bot replies back into the exact thread they answered.
- `board note` and `board ask` accept an optional `threadId` so Bots can also target a thread explicitly.
- The card sheet shows only top-level notes in the main list, with a hover/tap `Reply` button and a compact `N replies` bar beneath root notes that have replies. Opening a thread slides into a focused Thread sub-view inside the same `bt-board-sheet` surface, with the root note pinned at the top and a dedicated reply composer.

### Group chat threads (`ds-bot/src/host/`, `ds-bot/src/client/`)

- Thread replies live in the same append-only group ledger (`bot/ledger/group-<id>.jsonl`) with `threadId: <rootSeq>`. Main chat rows (`rowsView`) exclude records with `threadId` and attach `seq` plus a `thread: { count, lastAt, botIds, hasUser }` summary computed from an in-memory per-room index.
- Rounds are scoped by `(roomId, threadId)` instead of `roomId` alone (`runningRound`, `laterPosts`, `finalizing`, `roomBatches`), so main chat and threads run independently without blocking each other. Stopping a thread stops only that thread's round; "Stop all" stops main and all active thread rounds.
- Plain messages (without `@`) inside a group thread route through the same `openingCall(room, opener)` rule as main chat (to the Main Bot router / Chief, or group admin). Explicit `@Name` / `@all` calls the named members into the thread.
- When a thread member Session is lazily created (or reopened after archiving), its first prompt is seeded with up to 5 preceding main-chat lines, the root message, and any replies already in that thread. Later turns receive only unseen replies in that thread (`room.threadSeen[rootSeq][botId]`).
- Idle thread member Sessions are automatically archived (and removed from `room.threadSessions` and `groupOwners`) when idle past TTL or beyond the per-room cap, or when a Bot leaves / is deleted / the group is deleted. Messages stay permanently in the ledger; a later reply lazily creates a fresh Session seeded from the ledger.
- Host `api/bot` adds `group-thread-rows`, `group-thread-send`, and `group-thread-stop`.
- Client UI adds a `Thread` action and clickable `N replies` bar on group messages (`cells.ts` and `user-message.ts`), opening a Slack-style `ThreadPanel` inside DS Bot's existing right-side drawer (`details-drawer.ts`) with a pinned root message, live replies, `@mention` composer, and Stop control.

## Not done

- No nested threads (1 level only).
- No "Also send to channel" broadcast checkbox in v1.
- No IM platform thread mirroring in v1.
