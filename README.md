# scriba

Journal to Obsidian from Telegram. You send a text or a voice note and scriba writes it into
today's daily note, just because I am too lazy

> **This is a personal bot.** I built it for myself, so it makes a lot of assumptions about how my vault and machines are set up, and it probably won't work for you out of the box. It's public because the code might be useful. Read the assumptions before you try to run it.

## Assumptions

- **One user.** It only answers one Telegram user id, and it only writes to one Obsidian vault.
- **Your vault is served over MCP.** scriba reads and writes every note through an [mcpvault](https://www.npmjs.com/package/@bitbonsai/mcpvault) server behind an MCP gateway (Bifrost), with Obsidian Sync keeping the files in step with your devices. It needs a `write_binary` tool beside mcpvault's own for attachments, and `delete_note` exposed to its key.
- **Your vault looks like mine.** Daily notes under `notes/daily notes`, a `## Journal` heading to write under, a `## Habits` checklist, a daily-note template and an assets folder. You can change all of it (check [Environment](#environment)), but the defaults match my vault.
- **Tasks live in two notes.** One for work and one for personal, each with its tasks as a checklist under a single heading, tagged, with `[start:: yyyy-mm-dd]` (optional) and `[due:: yyyy-mm-dd]` (the deadline). That's the shape the Obsidian Tasks plugin queries, and you can configure the paths, headings and tags.
- **The vault is in English.** If you send something in another language, it gets translated on the way in.
- **You have a Claude subscription** (an OAuth token, not an API key). Enrichment runs on sonnet and falls back to haiku, then to a free Groq model if you set `GROQ_API_KEY`.
- **It runs as one always-on process.** Long polling, because it's simpler
- **It's deployed on Coolify.** The GH Actions here trigger the deploy because Coolify caches Docker image tags in a weird way. If you don't want that, just disable the actions

## Features

- When you send a message, scriba writes a placeholder right away and fills it in place once it's processed.
- Your voice notes go to Groq first, and to the local Parakeet sidecar if Groq fails or you don't have a key.
- It adds contextual `[[wikilinks]]`, and you confirm the ambiguous ones with a button.
- **TIL.** A text jot that starts with `TIL` (`TIL foo`, `til: foo`, `TIL - foo`) goes under the `## TIL` heading instead of `## Journal`, without the prefix. Everything else works the same. The heading is `TIL_HEADING`, and if the note doesn't have it the line is appended at the end of the note.
- You can edit a jot by replying to it with `s/old/new/`, `replace X with Y` or a freeform instruction. Replying with `/delete` removes it.
- **Embeds.** If you send a YouTube, tweet or image link, the entry keeps it as a normal link and the status message gets a 🖼 Embed button. Tap it and scriba rewrites the link as `![](url)`, so Obsidian shows it right in your note. You can go back with 🔗 Plain link. Any other link stays a link, Obsidian needs an iframe for those.
- A failed jot is retried up to 10 times, and every failure message has a 🔄 Retry and a 🗑 Delete button. If scriba gives up, the jot goes into the note un-enriched.
- **Task mode.** `/task` turns every message into a task, like "review the RFC by next friday" or "buy cat sand next week". Each one is split into a description, a start date and a deadline, and the type (work or personal) comes from what you said. Nothing is written until you confirm the card, and you can change any of it with its buttons. `/done` closes the mode.
- **One-message tasks.** `/taskadd finish the slides by thursday` reads the line with the model, so messy phrasing in any language works, and shows you the same card to confirm. If you send just `/taskadd`, it asks you for the line.
- **Task lists.** `/tasks` shows what's open, overdue, due today, due this week or in the next fortnight, and what's done. Every row is a button: you tap an open task to tick it off in the vault, and a done one to reopen it.
- **A task summary every morning.** At `TASKS_TIME` (09:00 by default) scriba sends what's due today plus anything still overdue, with the same tickable rows. This one always notifies you, and on a day with nothing due it doesn't send anything.
- **It spots tasks in your journal.** If a jot says you need to do something, scriba offers to make it a task on the same card, and asks when it's due, since a journal entry is often vague about that. You can switch this off from the task menu.
- **It spots things you learned.** If a jot reads like something you just learned, scriba asks "Move this to TIL?". Accept and the line moves from `## Journal` to `## TIL` in the same daily note, and you can still edit or undo it. Decline and it stays where it is. If the note has no TIL heading, the line isn't moved and the card says so. A jot that already went to the TIL section isn't asked about, and you can switch the cards off from the task menu.
- **Habits and day ratings.** If you have a habit checklist in your daily note, scriba can review it with you one habit at a time. It can also ask you to rate your day every night.
- **A follow-up after the rating.** Once you rate the day, scriba asks about whatever is still empty in that day's note. If there are no jots it asks "One line for the day?", and if the TIL section is empty it asks "Learned anything today?". If both are filled it asks nothing. Reply to a question and your answer goes in as a normal jot, enriched like any other, or tap Skip. The TIL answer is sent as a `TIL:` jot, so it goes under the TIL heading.
- **Switches and time for the nightly rating.** In `/menu` you can turn the nightly rating and its follow-up on or off, each on its own, and set the time the rating goes out. The time is `RATING_TIME` (00:00 by default) until you change it in the menu. A time before 12:00 rates the day that just ended, a later one rates the day still going. Turning the rating off also means no follow-up, since it starts from the rating. `/rate` and the menu's Rate today still work when the nightly one is off.

## Setup

You need Node 24, an always-on host with Docker, the vault's MCP server behind a gateway,
a Telegram bot, and a Claude subscription.

1. **Make a Telegram bot.** Talk to [@BotFather](https://t.me/BotFather), create one and copy the token.
2. **Find your Telegram user id.** Message [@userinfobot](https://t.me/userinfobot) or another raw message bot to get the id you want to allow.
3. **Get a Claude token.** Run `claude setup-token` and copy the result.
4. **Get a key for the vault's MCP.** Create a virtual key for scriba on the gateway and note the endpoint URL (`OBSIDIAN_MCP_URL`, by default `https://bifrost.homelab.lsantos.me/mcp/default-full`).
5. **Configure.** Run `cp .env.example .env` and fill it in. You need at least the four required variables, check [Environment](#environment) for the rest.
6. **Run it.** `docker compose up -d` starts scriba and the transcription sidecar.
7. **Say hi.** Message your bot and it should write to today's note. If nothing shows up, check `docker compose logs -f scriba`.

If you set `GROQ_API_KEY`, your voice notes are transcribed with Groq first. Without it, every voice note goes to the sidecar.

## Commands

Every command shows up in the bot's menu. You can type `/menu` for the interactive version, or `/help` to get them as a list.

## Jot lifecycle

A jot (a single journal entry) is written to the note **twice**. First as an instant placeholder, which fixes its order, and then as the enriched version in the same place. We only enrich after a batch flush, so the LLM calls are grouped, because they're expensive.

> Enrichment transcribes the audio if it's a voice note, attaches the image or video, links the text to your other notes with `[[wikilinks]]` and asks you about the ambiguous links. If it fails, scriba retries a few times, and when it gives up the jot goes in un-enriched with a retry button.

```mermaid
sequenceDiagram
    actor U as You (Telegram)
    participant B as Telegram views<br/>(JotService / EditService)
    participant Q as FlushQueue
    participant P as ProcessingService
    participant T as Transcriber<br/>(Groq / Parakeet)
    participant E as Enricher<br/>(Claude Agent)
    participant O as Obsidian vault<br/>(MCP via Bifrost)

    U->>B: message (text / voice / image / video)
    B->>O: append placeholder "⏳ ^id" under ## Journal
    B->>U: react ✍ + live status message
    B->>Q: enqueue jot id
    Note over Q: flush on 30s idle · 8 msgs · 120s cap

    Q->>P: processBatch(ids)
    P->>P: claim jot (atomic: pending → processing)
    opt audio
        P->>T: transcribe → English
        T-->>P: text
    end
    opt has text (text / audio)
        P->>E: text + wikilink candidates
        E-->>P: enriched text + ambiguous links
    end
    P->>O: replace "^id" line with the final entry
    P->>P: react 👌, edit status message, apply edits queued while processing

    opt ambiguous link
        P->>U: "Link X → [[Note]]?" (Yes / No)
        U->>B: choice
        B->>O: apply link (Yes), or remember the "no" forever
    end

    Note over P,O: on failure: retry (transient, ≤10)<br/>else post un-enriched + 🔄 Retry button
```

Each jot goes through these states:

```mermaid
flowchart LR
    pending -->|claim| processing
    processing -->|success| done
    processing -->|transient error, attempts &lt; 10| failed
    failed -->|retry sweep| processing
    processing -->|cap hit or unrecoverable| abandoned
    abandoned -->|🔄 Retry button| pending
```

## Environment

Most variables are in [`.env.example`](./.env.example), with a comment explaining each. [`src/config.ts`](./src/config.ts) validates the app's own settings and holds their defaults, and a few are read elsewhere: `CLAUDE_CODE_OAUTH_TOKEN` by the Claude Agent SDK, `LOG_LEVEL` and `LOG_JSON` by the logger, and `GIT_SHA` at boot. Four are required (`TELEGRAM_BOT_TOKEN`, `ALLOWED_TELEGRAM_USER_ID`, `CLAUDE_CODE_OAUTH_TOKEN`, `OBSIDIAN_MCP_KEY`), and the rest have working defaults.

## Develop

You can run it without Docker. [mise](https://mise.jdx.dev) pins Node 24 in `mise.toml`. The app reads its settings from the environment and never loads `.env` itself (only Docker Compose does), so the run command passes the file through Node's `--env-file`:

```sh
npm install            # Node 24, builds the better-sqlite3 addon
cp .env.example .env   # then fill in the four required values
node --env-file=.env --watch --import tsx src/index.ts   # watch mode, applies the schema at boot
npm test               # the whole suite
npm run test:coverage  # the suite with the coverage floors CI enforces
npm run typecheck
```

How the code is laid out, and the rules for changing it, are in [AGENTS.md](./AGENTS.md).

## License

Elastic License 2.0. Check [LICENSE](./LICENSE).
