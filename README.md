# wanderlog-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)

> This is [isaac-douglas](https://github.com/isaac-douglas)'s fork of [shaikhspeare/wanderlog-mcp](https://github.com/shaikhspeare/wanderlog-mcp), which did the original work. It is not published to npm: `npx wanderlog-mcp` installs the upstream package, not this one.

An MCP server that lets Claude (or any MCP-compatible agent) view and build [Wanderlog](https://wanderlog.com) trip itineraries through conversation.

Instead of clicking through the Wanderlog UI to plan a trip, you just ask:

> _"Create a 14-day Japan Golden Route trip — Tokyo, Hakone, Kyoto, Nara, and Osaka."_

The agent calls the tools, interleaves places and notes for each day, adds hotel blocks, ferries, buses, trains, rental cars, and checklists, and you end up with a fully populated Wanderlog trip in a few minutes.

## Upgrading from 0.3

Calls that worked in 0.3 and now fail or do something else, each with what to do instead. To upgrade, install a release as in [Step 2](#step-2--configure-your-mcp-client): `npx wanderlog-mcp` keeps giving the upstream package, not this one.

- `wanderlog_get_trip_url` without `mode` gives the view-only link, not the edit link: pass `mode: "edit"` for a link that lets others change the trip.
- `wanderlog_search_guides` replies in text, not JSON, and `wanderlog_get_guide` no longer prints a `Key:` line: take each `guide_key` from its line of the search reply.
- `wanderlog_remove_place`, `wanderlog_annotate_place` and `wanderlog_add_expense` change nothing when a reference can mean several things ("the hotel" in a trip with two, or part of a name that a booking also has): use the full name, add "on day 2", or say "1st hotel".
- "1st hotel" or "2nd flight" counts bookings by date, not by their place in the list: check the dates, or name the booking.
- "May 4" is refused where a trip longer than a year has two: give the day as YYYY-MM-DD.
- `wanderlog_edit_note` refuses `old_text` that occurs twice in one note, where it changed the first: quote more of the text around the one you mean.
- Note and checklist-item text is now read as Markdown (bold, italics, links, lists): put a backslash before a marker you want kept as typed, such as `\*` or `1\.`.
- `wanderlog_annotate_place` replaces a place's note, where it added the new text in front of the old: include any old text you want to keep.
- `wanderlog_add_note` refuses `day: ""`: omit `day` to add to "Places to visit".
- Part of a place's name counts only from the start of a word: "mile" finds Milestone Cafe, "one" does not. Use the start of a word, or the full name.
- "one", "item", "place", "thing", "stop" and "entry" name nothing, even with "last" or a day, unless a place is called that: give the place's name.
- `24:00` is refused: for midnight use `00:00`, not `24:00`.
- A `start_time` equal to the `end_time` is refused: give only `start_time`.
- The HTTP server answers 403 to a web page on another host: list its origin in `WANDERLOG_ALLOWED_ORIGINS` (comma-separated).
- The HTTP server now listens on the address in `HOST`, which it ignored: unset `HOST`, or set it to `0.0.0.0`, to listen on every interface as before.

## What's New in v0.4.0

- `wanderlog_add_flight`, `wanderlog_edit_flight`, `wanderlog_add_transit` and `wanderlog_add_car_rental` — add flights, ferries, buses, trains and rental cars, and change a flight that's already there.
- `wanderlog_search_hotels` — compare offers for your dates from Airbnb, Expedia, Google and Kayak.
- Expenses and journal — list, edit and remove budget expenses (which no longer need a linked place), and list, add, edit and remove journal stops.
- Organizing — create, rename and delete custom lists, move places, notes, checklists and reservations, reorder places and lists, and `wanderlog_sort_day` to put a day's timed stops in order.
- Notes and checklists — formatting is read and written as Markdown, items can be added, ticked or removed, and a list or day can have its own note.
- `wanderlog_delete_trip` and `wanderlog_get_trip_forwarding_email` — delete a trip you own (its exact title confirms it), or get the address to forward reservation emails to.
- Writes are checked against Wanderlog before they're reported as made, and the reply says so when that can't be confirmed.
- Safer by default — `wanderlog_get_trip_url` gives the view-only link unless you ask to edit, and a reference that can mean several bookings or places changes nothing.
- Some calls that worked in 0.3 now fail or behave differently: see [Upgrading from 0.3](#upgrading-from-03). New features and fixes are listed in the [release notes](https://github.com/isaac-douglas/wanderlog-mcp/releases).

## What's New in v0.3.1

- Wanderlog rate-limits rapid edits — burst mutations (an LLM building a full itinerary) now retry automatically with backoff instead of failing with an opaque "Submit op timeout".
- Rate-limit rejections that can't be retried surface as a clear error instead of a 10-second hang.
- New day sections created by `wanderlog_update_trip_dates` now match Wanderlog's native section shape exactly.

## What's New in v0.3.0

- `wanderlog_search_guides` + `wanderlog_get_guide` — discover and read user-written Wanderlog travel guides. The LLM can ask "what guides exist for Vietnam?" and pull full itineraries to use as inspiration.
- `wanderlog_remove_note` — remove standalone note blocks by natural-language reference.
- `wanderlog_edit_note` — find-and-replace across note blocks, place annotations, and checklist titles/items.
- Detailed mode no longer truncates place notes or note blocks — guides and itineraries render their full commentary.
- Fixes: notes containing embeds no longer render as `[object Object]`; place references now match across hyphen/dash differences (e.g. `"Roppongi Hills - Tokyo City View"`).

## What's New in v0.2.0

- `wanderlog_rename_day` — replace auto-generated day headings (e.g. `"Barcelona"`) with descriptive ones (`"Arrival — Feria de Abril"`). Pass `""` to reset back to the default.
- Tools table now documents `wanderlog_annotate_place` and `wanderlog_add_expense` (shipped previously, missing from v0.1.0 docs).

## What's New in v0.1.0

- Full itinerary building: places, notes, hotels, and checklists in a single conversation
- `wanderlog_search_places` — find real-world places near any destination using Wanderlog's place database
- `wanderlog_add_note` — interleave transit tips, booking info, and local advice between places
- `wanderlog_add_checklist` — pre-trip and per-day checklists (visa, currency, timed-entry tickets)
- Short MCP server instructions: how to find trips and places, and how to recover from a change that failed
- Startup auth probe — catches expired cookies immediately instead of failing mid-conversation

## Example Prompts

```
"What trips do I have in Wanderlog?"
```

```
"Create a 7-day itinerary for Lisbon starting June 1 — include restaurants, day trips,
and a hotel near the waterfront."
```

```
"Add a day trip to Sintra on day 3 of my Lisbon trip."
```

```
"I'm spending 5 days in Tokyo — build me a full itinerary with museum visits, ramen spots,
and a ryokan in Shinjuku."
```

```
"Look at my Barcelona trip and add practical notes for getting between each place."
```

```
"Add a pre-trip checklist to my Paris trip — visa, currency, offline maps, travel insurance."
```

```
"Move my Rome trip back by two weeks."
```

```
"Give me the shareable link to my Kyoto itinerary."
```

```
"Remove the Colosseum from day 2 of my Rome trip."
```

## Tools

| Tool                                  | What it does                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `wanderlog_list_trips`                | List trips in your account                                                                        |
| `wanderlog_get_trip`                  | View a full itinerary, or filter to a single day                                                  |
| `wanderlog_get_trip_url`              | Get a shareable wanderlog.com link                                                                |
| `wanderlog_get_trip_forwarding_email` | Get a trip's `trip+<id>@wanderlog.com` import address                                             |
| `wanderlog_search_places`             | Find real-world places near a trip's destination                                                  |
| `wanderlog_search_guides`             | List user-written travel guides for a destination, with fallback suggestions when none exist      |
| `wanderlog_get_guide`                 | Read the full content of a public Wanderlog guide (sections, places, notes)                       |
| `wanderlog_search_hotels`             | Search Wanderlog's hotel aggregator (airbnb/expedia/google/kayak) with per-vendor deal comparison |
| `wanderlog_create_trip`               | Create a new trip with destination + date range                                                   |
| `wanderlog_delete_trip`               | Delete a trip you own; requires its exact title as confirmation                                   |
| `wanderlog_add_place`                 | Add a place by name or `place_id`, optionally at a position or under your own name                |
| `wanderlog_add_note`                  | Add a note (transit tips, booking info, local advice), at the end or a chosen position            |
| `wanderlog_edit_note`                 | Find-and-replace text in notes, place annotations, and checklists                                 |
| `wanderlog_remove_note`               | Remove a standalone note block by natural-language reference                                      |
| `wanderlog_add_hotel`                 | Add a hotel booking with check-in/check-out dates                                                 |
| `wanderlog_add_transit`               | Add a ferry, bus, or train leg (carrier, from/to, dates/times) to the shared Transit section      |
| `wanderlog_add_car_rental`            | Add a rental car with pick-up/drop-off locations and times                                        |
| `wanderlog_add_flight`                | Add a flight (airline, number, IATA airports, local dates/times) to the Flights section           |
| `wanderlog_edit_flight`               | Change a flight's airports, dates/times, confirmation number, or notes, preserving other details  |
| `wanderlog_add_checklist`             | Add a pre-trip or per-day checklist, or items to one that is there                                |
| `wanderlog_set_checklist_item`        | Tick, untick or remove a checklist item by its text                                               |
| `wanderlog_add_expense`               | Log a budget expense (amount, category, currency), optionally linked to a place                   |
| `wanderlog_list_expenses`             | List budget expenses, optionally filtered by description / date / amount / currency               |
| `wanderlog_remove_expense`            | Remove a budget expense by description (with optional date / amount / currency filters)           |
| `wanderlog_edit_expense`              | Change a budget expense's description, amount, currency, category, or date                        |
| `wanderlog_annotate_place`            | Set a place's note (replacing the old one), start/end time, or both                               |
| `wanderlog_remove_place`              | Remove a place by natural-language reference                                                      |
| `wanderlog_move_block`                | Move a place, note, checklist or reservation within or between days and lists                     |
| `wanderlog_move_place`                | The same for a place, with a position counted among places only                                   |
| `wanderlog_reorder_places`            | Reorder places within one list or itinerary day using explicit 1-based positions                  |
| `wanderlog_reorder_sections`          | Reorder custom lists using 1-based positions                                                      |
| `wanderlog_sort_day`                  | Sort a day's timed stops by start time; notes and untimed blocks stay where they are              |
| `wanderlog_update_trip_dates`         | Change a trip's date range                                                                        |
| `wanderlog_rename_day`                | Set a day's heading or own note                                                                   |
| `wanderlog_add_section`               | Create a uniquely named custom list, optionally after another section                             |
| `wanderlog_update_section`            | Rename a custom list, or set any list's own note                                                  |
| `wanderlog_delete_section`            | Permanently delete a custom list and all blocks inside it                                         |
| `wanderlog_list_journal`              | List journal (travelogue) stops, optionally filtered by title or date                             |
| `wanderlog_add_journal`               | Add a journal stop: a place + date/time + text entry                                              |
| `wanderlog_edit_journal`              | Edit a journal stop's title, text, or date/time (or the journal summary)                          |
| `wanderlog_remove_journal`            | Remove a journal stop by title (with an optional date filter)                                     |

### Managing custom lists

Custom sections are undated lists outside Wanderlog's protected default/system sections.
Create one with `wanderlog_add_section`, rename it with `wanderlog_update_section`, and delete
it with `wanderlog_delete_section`. Deleting is destructive: every block in that section is
removed. Section headings used by these tools must be unique (matching ignores case); ambiguous
or duplicate targets return errors without submitting a mutation.

### Referring to flights

`wanderlog_edit_flight` accepts a flight code (`UA3553` or `UA 3553`), a route (`EWR-YYZ`) or an
ordinal (`1st flight`). An ambiguous reference lists the candidates and changes nothing.

### Moving places between lists and days

`wanderlog_move_place` moves the existing place block rather than creating a copy, so its note,
start/end time, images, booking fields, and unknown metadata travel with it. Supply exactly one
destination: `target_section` for an undated custom list (or `Places to visit`), or `target_day`
for `day 2`, `May 4`, or an ISO date such as `2026-05-04`.

An optional `position` is 1-based among places at the destination; omit it to append after the
last place. If a place name occurs more than once, qualify `place_ref` with an ordinal and/or
day, for example `2nd Starbucks on day 3`. Ambiguous places, duplicate section headings,
unknown days, and out-of-range positions return errors without submitting a mutation.

### Reordering places and custom lists

`wanderlog_reorder_places` changes one place's 1-based position within exactly one `section` or
`day`. `wanderlog_reorder_sections` similarly changes one custom list's position among custom
lists only. Both operations move the original object intact; they do not rebuild or truncate
metadata. Position 1 selects the first place/list, and the current count selects the last.

## Prerequisites

- **Node.js 22 or newer**
- **A [Wanderlog](https://wanderlog.com) account**
- An MCP-compatible client: Claude Code, Claude Desktop, OpenAI Codex, Cursor, VS Code, or any stdio MCP host

## Setup

### Step 1 — Get your Wanderlog session cookie

Wanderlog doesn't have a public API, so wanderlog-mcp authenticates using your browser session cookie (`connect.sid`). It's valid for roughly a year and never leaves your machine.

**Treat it like a password** — it grants the same access you have in the Wanderlog UI.

#### Chrome / Edge

1. Go to [wanderlog.com](https://wanderlog.com) and log in
2. Press `F12` to open DevTools
3. Click the **Application** tab
4. In the left sidebar expand **Storage → Cookies → https://wanderlog.com**
5. Find the row where **Name** is `connect.sid`
6. Click the row, then double-click the **Value** cell and copy the full string — it starts with `s%3A` and is ~100 characters long

#### Firefox

1. Go to [wanderlog.com](https://wanderlog.com) and log in
2. Press `F12` to open DevTools
3. Click the **Storage** tab
4. In the left sidebar expand **Cookies → https://wanderlog.com**
5. Find `connect.sid` in the table, click it, and copy the **Value**

> **Why can't I use `document.cookie` in the console?**
> Wanderlog sets `connect.sid` with the `HttpOnly` flag, which deliberately blocks JavaScript from reading it (XSS protection). DevTools bypasses this restriction — that's why it works and the console doesn't.

### Step 2 — Configure your MCP client

The examples run a release tarball. Replace `VERSION` (in both places) with a version from the
[releases page](https://github.com/isaac-douglas/wanderlog-mcp/releases), and change it to update:
npx caches by URL, so a `latest` link would keep running the old build.

If there is no release yet, or you want to run from source, clone the repository, run
`npm ci && npm run build`, and use `node` with the argument `/absolute/path/to/wanderlog-mcp/dist/index.js`
in place of `npx` and the URL.

#### Claude Code

```bash
claude mcp add wanderlog-mcp --env WANDERLOG_COOKIE="s%3A...your value here..." \
  -- npx https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz
```

#### Claude Desktop

Edit `claude_desktop_config.json`:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "wanderlog": {
      "command": "npx",
      "args": [
        "https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz"
      ],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

Restart Claude Desktop after saving.

#### Cursor

Settings → MCP → Add server, or edit `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "wanderlog": {
      "command": "npx",
      "args": [
        "https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz"
      ],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

#### VS Code (GitHub Copilot)

Add to your workspace `.vscode/mcp.json`:

```json
{
  "servers": {
    "wanderlog": {
      "type": "stdio",
      "command": "npx",
      "args": [
        "https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz"
      ],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

#### OpenAI Codex

Edit `~/.codex/config.toml`:

```toml
[mcp_servers.wanderlog]
command = "npx"
args = ["https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz"]

[mcp_servers.wanderlog.env]
WANDERLOG_COOKIE = "s%3A...your value here..."
```

Run `/mcp` inside Codex to confirm the server loaded.

### Step 3 — Verify

Ask your agent: _"What trips do I have in Wanderlog?"_

It should call `wanderlog_list_trips` and return your account's trips. If it fails, see [Troubleshooting](#troubleshooting) below.

## Host it for your phone

The HTTP server (`dist/http.js`) can run on [Fly.io](https://fly.io) as your own private server, which you add to Claude or ChatGPT as a custom connector. It then works with your computer off.

With `WANDERLOG_ACCESS_KEY` set it serves one person: it signs in to Wanderlog with `WANDERLOG_COOKIE`, and answers only requests that carry the access key, or a token got by entering that key on its sign-in page (OAuth).

| Variable               | Meaning                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `WANDERLOG_ACCESS_KEY` | A long random key that you make up, at least 32 printable characters with no spaces. Turns this mode on.  |
| `WANDERLOG_COOKIE`     | Your `connect.sid` cookie ([Step 1](#step-1--get-your-wanderlog-session-cookie)). Required in this mode.  |
| `WANDERLOG_PUBLIC_URL` | The server's public address, which turns on OAuth sign-in. Not needed on Fly: `https://YOUR-APP.fly.dev`. |

### Deploy

You need a Fly.io account, [flyctl](https://fly.io/docs/flyctl/install/) and a clone of this repository. App names are shared by all Fly users, so use your own in place of `YOUR-APP` (`-a` overrides the `app` in `fly.toml`). Do not run `fly launch`, which rewrites `fly.toml`.

```bash
fly auth login
fly apps create YOUR-APP
openssl rand -hex 32                      # your access key: save it in a password manager
fly secrets import --stage -a YOUR-APP    # type the two lines below, then press Ctrl-D
# WANDERLOG_ACCESS_KEY=...
# WANDERLOG_COOKIE=s%3A...
fly deploy --ha=false -a YOUR-APP         # one machine
curl https://YOUR-APP.fly.dev/healthz     # {"status":"ok",...}
```

`fly secrets import` keeps the values out of your shell history. The machine never stops, so Fly bills it for the whole month (see [Fly's prices](https://fly.io/docs/about/pricing)).

### Deploy each release from GitHub

The last job of [release.yml](.github/workflows/release.yml) deploys every release to this repository's own app. It checks that `/healthz` reports the new version and that `/mcp` refuses a request without a key. It then runs [a short read-only smoke test](scripts/deployed-smoke.mjs) inside the machine, against the public address: the version and tool list, a wrong key, the OAuth sign-in, your trip list (not printed), a guide search, one guide and a hotel search. If the wrong key, the version or the tool list fails, the previous image is put back. Any other failure fails the job and keeps the release, as Wanderlog may be down, slow or rate-limiting, or the login may have expired; so does a smoke test that could not run. It needs the repository secret `FLY_API_TOKEN`, a token that can deploy this one app; without it the job does nothing. Make it on your own computer, which passes it to GitHub without showing it:

```bash
fly tokens create deploy -a YOUR-APP --name "GitHub release deploy" --expiry 8760h | gh secret set FLY_API_TOKEN -R OWNER/REPO
```

It expires after a year; run the command again to replace it. In a fork, change the repository and app names in the `deploy` job first.

Every six hours [uptime.yml](.github/workflows/uptime.yml) also asks this repository's own server for `/healthz`, and GitHub mails the owner if it never says it is ok. It does nothing in a fork.

### Add it to Claude (iPhone app)

1. In a browser, open claude.ai's [connectors page](https://claude.ai/customize/connectors) and choose **Add**, then [**Add custom connector**](https://claude.com/docs/connectors/custom/add-unlisted).
2. Enter the URL `https://YOUR-APP.fly.dev/mcp`.
3. As the sign-in choice, take **API key**, send it as `Authorization: Bearer` and enter the access key. If the dialog has **Request headers** instead, add the header `authorization` with the value `Bearer ` followed by the key. **OAuth** works too: it opens your server's sign-in page, where the access key goes.
4. Choose **Connect**.
5. In the Claude iPhone app, tap **+** in the message box, then **Connectors**, and switch it on.

### Add it to ChatGPT (iPhone app)

ChatGPT signs in with OAuth only.

1. In a browser, open [chatgpt.com](https://chatgpt.com), go to **Plugins**, choose **Add (+)**, then **Add custom MCP server**. TODO(verify): which ChatGPT plans allow a custom server's tools to change things, not only read.
2. Enter the URL `https://YOUR-APP.fly.dev/mcp` and choose **OAuth**.
3. On the sign-in page that opens, check that it names `chatgpt.com`, enter the access key and choose **Allow**.
4. TODO(verify): whether the ChatGPT iPhone app runs custom servers, and how to switch this one on there.

### Replacing the login

When Wanderlog stops accepting the cookie, every tool call says that the login on the server has expired. Copy a new cookie ([Step 1](#step-1--get-your-wanderlog-session-cookie)), run `fly secrets import -a YOUR-APP`, enter `WANDERLOG_COOKIE=s%3A...` and press Ctrl-D. The machine restarts with it; the connector stays as it is.

From a phone, you can set the secret on the app's **Secrets** page in the [Fly.io dashboard](https://fly.io/dashboard); if the app does not restart by itself, or ever hangs, restart its machine from the dashboard. Getting the cookie still needs a computer's browser, so before a trip replace it with a fresh one.

To change the access key, import a new `WANDERLOG_ACCESS_KEY` the same way. That signs out ChatGPT and every other app signed in with OAuth, so remove the connector in each app and add it again.

### Risks

- Whoever has the access key can read, edit and delete your trips. If it may have leaked, change it.
- An app you allow on the sign-in page can do the same. Removing the connector in the app does not cancel its tokens on the server: they run out after 90 days without use, and changing the access key cancels them at once.
- Enter the access key on the sign-in page only when you are adding the connector yourself, never from a link someone sent you.
- Your Wanderlog cookie is stored as a secret on Fly. Anyone who controls your Fly account can get it.
- The server is on the public internet. Wrong keys are refused, and after 20 in a minute answered 429; the right key always works.

## Refreshing your cookie

The cookie lasts about a year but can die sooner if you log out of wanderlog.com, change your password, or Wanderlog revokes the session. When that happens every tool call returns:

> **Wanderlog session invalid or expired**, followed by how to copy a new `connect.sid` cookie.

Repeat Step 1 above, update your config, and restart your MCP client.

## Troubleshooting

**Every tool says Wanderlog is not set up**
`WANDERLOG_COOKIE` is missing or is not a `connect.sid` value. The reply says which; fix it in your config and restart the server.

**Server starts but list_trips returns an auth error**
Your cookie is expired or wrong. Re-capture it from DevTools and update your config.

**Running the server in a terminal appears to hang**
The server speaks stdio MCP — it's designed to be launched by an MCP host, not run directly in a terminal. Run it through Claude Code or Claude Desktop as described above.

**Tools work but the agent ignores notes/checklists**
Ask for them: say that you want notes, times and checklists, not only places.

## Security

- The cookie is stored only in your MCP client config, never committed or logged
- wanderlog-mcp runs on your machine, or on a server you deploy yourself ([Host it for your phone](#host-it-for-your-phone)) — there's no relay server of ours
- The startup auth probe validates your cookie without printing its value
- To revoke access: log out of wanderlog.com (invalidates all sessions), then re-capture

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, releases and syncing with upstream, and
[AGENTS.md](AGENTS.md) for the architecture and rules. Run `npm run verify` before submitting.

## Disclaimer

wanderlog-mcp is an unofficial third-party tool, not affiliated with or endorsed by Wanderlog. It works by calling Wanderlog's private web-client API, which may change without notice. Use at your own risk.

## License

MIT — see [LICENSE](LICENSE)

---

Originally made by [shaikhspeare](https://github.com/shaikhspeare). This fork is maintained by
[isaac-douglas](https://github.com/isaac-douglas).
