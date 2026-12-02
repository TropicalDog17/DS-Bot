# IM forum topics

## Problem

The board pushes every card line to the Main Bot's direct IM chat: questions, reviews, done and
stopped cards, watchdog alerts, plus the card threads' own answers labelled `**Bot · card**:`.
With several cards running, one chat interleaves all of them and the user cannot follow any one card.

## Decision

A Telegram supergroup with Topics turned on (a forum) becomes the Main Bot's home when the Bot
account is in it:

- **Binding.** The first message from a paired user in a forum group registers the chat and binds
  it to the account's own Bot, with no step in the IM panel. A chat that was registered before it
  became a forum is bound the same way the first time a forum message arrives. The bot must be an admin
  that may manage topics, so that it sees all messages and can create topics.
- **Home topic.** DS Bot creates a topic named after the Bot (for example "Chief") and says there
  that it is connected. It does not use General, which other tools and people already use.
- **Project topics.** A card has an optional project (a short name such as "IAM"). Every project
  that sends a line to IM gets a topic of its own, named after the project; the topic stays open.
  Cards without a project use the home topic. A first version gave every card its own topic, which
  made too many topics to follow; a project groups the cards the user thinks of together.
- **A card's project.** The Bot names it when it opens or updates a card (`project`), reusing the
  exact spelling of an existing project; an empty value clears it. A card opened without one takes
  the project of an earlier card whose project matches its title prefix (`IAM: OTP mail` → "IAM").
  The board shows it as `[IAM] title`.
- **Where lines go.** While the Main Bot has a forum chat:
  - board pushes with a card go to its project's topic; pushes without a card go to the home topic;
  - learning proposals, and question, approval and view cards that have no message of the user's
    to follow, go to the home topic or to the card's project topic;
  - a card thread answering a message from the forum speaks in its project's topic, labelled
    `**Bot · <ticket key or short title>**:` because the topic holds several cards.

  The direct chat still gets the answers to messages written there.
- **What the user writes.** In the home topic and in project topics no @mention is needed. A reply
  to a pushed line is a note on that card, as in the direct chat: it goes to the board, else to the
  card's thread, else to the Main Bot, which is told what card the message is about. Any other
  message in a project topic goes to the Main Bot, which is told the project; a number answers an
  open card only in reply to it. General and other topics need an @mention, and the answer goes back
  to the topic it came from.
- **A deleted topic.** A send to a topic Telegram no longer has goes to General, and DS Bot
  forgets the topic. The next line makes a new one.

## Shape

- A topic's chat key is `<chat id>#<thread id>`. Connection records (`conn.chats`), bindings and
  pairing stay on the plain chat id; everything that addresses one conversation (the outbox, card
  messages, pushed-line ids, reply origins) carries the topic key as it is.
- The Telegram adapter reads `is_topic_message` and `message_thread_id` and sends with
  `message_thread_id`. It ignores the `forum_topic_created` message that Telegram puts as the reply of
  every message in a topic. Its handle has `topics.create`.
  An adapter without `topics` keeps today's behavior.
- Topic ids live in the connection's IM runtime file (`im/<connection>.json`), by chat: the home
  topic and one entry per project (by lowercase name) with its name and thread. Entries left by the
  per-card version are ignored.
- The board tells the host a card's title, key, project and whether it is open through
  `dsBotNotes.onCardInfo`.

## Not done

- Other platforms have no topics; Feishu, DingTalk and WeCom keep the direct-chat behavior.
- Group chats bound to a team group (room) do not get project topics.
