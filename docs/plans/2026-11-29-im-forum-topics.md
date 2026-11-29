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
- **Card topics.** Every card that sends a line to IM gets a topic of its own, named
  `<ticket key or card id> · <title>` (128 characters at most). The topic closes when the card is
  done or cancelled and opens again when a line for that card arrives while the card is open.
- **Where lines go.** While the Main Bot has a forum chat:
  - board pushes with a card go to that card's topic; pushes without a card go to the home topic;
  - learning proposals, and question, approval and view cards that have no message of the user's
    to follow, go to the home topic or to the card's topic;
  - a card thread answering a message from the forum speaks in its card's topic, without the
    `**Bot · card**:` label.

  The direct chat still gets the answers to messages written there.
- **What the user writes.** In the home topic and in card topics no @mention is needed. A message
  in a card topic is a note on that card, as a reply to a pushed line is today: it goes to the board,
  else to the card's thread, else to the Main Bot, which is told what card the message is about. A
  number there answers the topic's latest open card. General and other topics need an @mention,
  and the answer goes back to the topic it came from.
- **A deleted topic.** A send to a topic Telegram no longer has goes to General, and DS Bot
  forgets the topic. The next line makes a new one.

## Shape

- A topic's chat key is `<chat id>#<thread id>`. Connection records (`conn.chats`), bindings and
  pairing stay on the plain chat id; everything that addresses one conversation (the outbox, card
  messages, pushed-line ids, reply origins) carries the topic key as it is.
- The Telegram adapter reads `is_topic_message` and `message_thread_id` and sends with
  `message_thread_id`. It ignores the `forum_topic_created` message that Telegram puts as the reply of
  every message in a topic. Its handle has `topics.create`, `topics.close` and `topics.reopen`.
  An adapter without `topics` keeps today's behavior.
- Topic ids live in the connection's IM runtime file (`im/<connection>.json`), by chat: the home
  topic and one entry per card with its thread, Bot and whether it is closed. At most 300 card
  topics are remembered; the oldest closed ones are forgotten first.
- The board tells the host a card's title, key and whether it is open through
  `dsBotNotes.onCardInfo`; closing a card thread asks the IM side to bring topics in line with
  their cards.

## Not done

- Other platforms have no topics; Feishu, DingTalk and WeCom keep the direct-chat behavior.
- Group chats bound to a team group (room) do not get card topics.
