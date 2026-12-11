# Impostor Party

A real-time party game for 3–6 players. Everyone answers a private prompt; one player receives a different prompt. Compare answers, discuss, vote, and reveal results. Scores reward crew members who catch the impostor and the impostor for fooled crewmates; no one is eliminated.

The bright card-table interface keeps player identities and answers front and center, with sequential answer reveals. It adapts to mobile and respects reduced-motion preferences.

- **Online** (default): Compare answers on your screen before voting.
- **Same Room**: The host selects this mode in the lobby and plays too. Everyone joins from their own device using the usual invite link or room code. After submitting, tap **Show my answer** to share it in person, then tap **Ready to vote** when you're done talking. The game waits for everyone before showing the real question and opening the vote. Other players' answers stay off your screen until the results recap.

In either mode, a strict majority of current members must vote to reroll a question. After results, a strict majority must vote to start the next round. Tap a vote button again to take back your vote before the threshold. Temporary disconnections preserve next-round consent and do not block a connected majority; an actual departure clears it. Starting a round from the lobby requires every current member to be connected. The host can still return the room to the lobby from results.

## Run locally

Requires Bun 1.3 or newer.

```sh
bun install
bun run dev
```

Open `http://localhost:3000`. The default database is `data/impostor.sqlite`.

## Build and run

```sh
bun run build
APP_ORIGIN=https://party.example.com \
HOST=0.0.0.0 \
PORT=3000 \
DATABASE_PATH=/var/lib/impostor-party/party.sqlite \
bun run start
```

`APP_ORIGIN` is required in production and must be the exact public HTTP(S) origin, without a path. Put the SQLite database on persistent storage. Run one long-lived Bun process; the deployment must support WebSocket upgrades. When using a reverse proxy, configure it to forward upgrades and set equivalent edge rate limits. The app does not provision a domain, proxy, or hosting account.

Guest identity is held in an HTTP-only cookie scoped to a browser profile. Clearing that profile's cookies loses its guest session. Private rooms require an invitation; public rooms appear in discovery only while the host is connected and the room is open.

## Suggest a question

Choose **Suggest a question** on Home or Questions, or open `/suggest` directly. No account or room is needed. Write one short question, choose its category and language, and mark it Spicy only if it is for adults. Questions are sent for review, not added directly to games.

## Adding built-in questions

Give each short, standalone question a stable ID, a topic pool, and a required `matchGroup` that describes plausible shared answers. Match groups are based on what players could reasonably answer in common, not exact wording; numeric prompts should use compatible answer types and ranges. Use `screen_star` for actors and celebrity prompts that can accept an actor as an answer; keep broad celebrity-name prompts in `celebrity_name`.

The game pairs questions with the same match group across pools. For numeric prompts, use the existing `num_micro`, `num_teens`, `num_100_250`, `num_minutes`, `num_percentage`, `num_scale_10`, or `num_year` groups according to plausible answers; these are matching categories, not answer caps. Numeric answers remain free text, so authored numeric prompts should invite bare-number responses. Localized questions go in the same pools as shared questions: a French room, for example, draws from French originals and shared English prompts, which the game translates.

Use `angle` for the prompt's intent (`pos`, `neg`, `neutral`, `weird`, or `random`). After a built-in normal prompt is chosen, if it has eligible partners of both angle classes, the game chooses a same-angle partner one-quarter of the time and a different-angle partner three-quarters of the time. If only one kind is available, the game uses that kind. With Spicy on, eligible Spicy and non-Spicy pairs each have a 50% chance, independent of how many pairs each class contains; if only one class is available, the game uses it. Friendly excludes Spicy cards, and custom pairs remain unflagged and play as entered. Normal prompt text is not repeated until eligible alternatives are exhausted; question-pair IDs cycle through an unused-pair bag.

The matcher blocks exact duplicate wording after trimming and lowercasing, plus pairs with the same non-empty `premise` tag. Use `matchGroup` for prompts with plausible shared answers and the same `premise` tag for alternate phrasings of one underlying idea you do not want paired. Every question needs at least two distinct written alternatives in each topic, mode, and language where it can appear; `bun test ./tests/game.test.ts` measures this against the generated pairs for the full built-in catalog.

Approved community suggestions appear in the question browser. They enter built-in rounds only after they are added to the authored catalog with a match group. Host-written pairs still play as entered.

When adding a card, write a simple prompt, choose one `matchGroup`, then preview its stable ID:

```sh
bun run preview:question <card-id>
```

The preview reports the count of distinct alternative prompts for all topics and the card's own topic, with up to five deterministic examples per available mode. It shows Normal/Friendly and Spicy coverage where applicable; examples are candidate matches, not random gameplay samples. English/shared cards default to English, while localized cards default to their native locale. Override the room language with `--language <en|pl|es|de|fr>`.

## Checks

```sh
bun run typecheck
bun test ./tests
```
