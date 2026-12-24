# FoundryKeeper

A Foundry VTT (v13 and v14) module that keeps a world in step with a [LegendKeeper](https://www.legendkeeper.com) project.

- **Journals sync both ways.** A journal entry created or edited in Foundry appears in LegendKeeper, and a page created or edited in LegendKeeper appears in Foundry. Renames, moves between folders, and deletions follow too.
- **Scenes become LegendKeeper maps (one way).** Each scene with an image background gets a LegendKeeper map with that image. Renaming the scene or changing its background updates the map. A Foundry v14 scene with several levels gets one map, showing the level the scene opens on, with the notes of every level as pins. Nothing on the LegendKeeper map changes the scene, except pins:
- **Pins become map notes.** A pin on a scene's LegendKeeper map appears on the scene as a map note, linked to the synced journal entry for the page the pin points at. Notes you add on the scene go back to LegendKeeper as pins, and moving either moves the other.

- **Calendar (optional).** Link a LegendKeeper timeline and its calendar (built-in or your own) becomes Foundry's world calendar, so the in-game date is the same in both. A "Current date" event on that timeline follows Foundry's world time, and dragging it in LegendKeeper changes the date in Foundry.

- **One-off copies** in either direction, for starting a new LegendKeeper project from an existing world or the reverse. Copying from LegendKeeper also turns its maps into new scenes, with their pins as notes.

- **Search LegendKeeper from Foundry.** Press **Ctrl+K** (or the magnifying glass at the top of the Journal sidebar) to search page names, aliases and text in LegendKeeper. Enter opens the synced journal entry at the matching page; pages that aren't synced, or Shift+Enter, open in LegendKeeper.
- **Log timeline events from play.** Type `/lkevent The mill burned down` in chat (or use "Log timeline event" on a journal entry, scene or chat message) and the event lands on a LegendKeeper timeline, dated with the in-game date and linked to the page or scene. See [Timeline events](#timeline-events).

## How it works

```
Foundry (GM's browser)                                    LegendKeeper
  FoundryKeeper module ── GET / POST / PUT / DELETE ──────> /api/v3
        │
        └──────────────── PATCH ──> relay (Worker) ───────> /api/v3
```

- The sync runs in one GM's browser: the active GM with the lowest user id among GMs who saved a LegendKeeper API key. Foundry fires document hooks on every client, so that browser sees changes made by anyone. If no such GM is online, nothing syncs; changes made meanwhile on either side are picked up when one logs in.
- The API key is stored per browser (a client setting), never in the world, so players can't read it.
- LegendKeeper's API answers CORS for browsers, so the module calls it directly. **Except PATCH:** LegendKeeper's CORS headers leave it out, and renames, map images and pin moves need it. The [relay](relay/) forwards requests to the LegendKeeper API unchanged and adds the missing CORS header. It also serves LegendKeeper images to the browser (`/asset?url=`), which the LegendKeeper → Foundry map copy needs. It stores nothing. Without a relay, journals still sync both ways, pins still sync (moves re-create the pin), but renames don't reach LegendKeeper and scene maps get no image.
- LegendKeeper has no change feed and doesn't bump `updatedAt` for content edits, so the module polls: the resource list every cycle (names, tree, documents, deletions), and each page's content `version` a few pages per cycle, plus immediately when you open a synced journal entry.

### Mapping

| LegendKeeper | Foundry |
|---|---|
| Page (resource) | Journal entry |
| Page document (type `page`) | Text page of that entry |
| Page with child pages | A folder (holding the children) plus, if it has content, an entry of the same name inside it |
| Hidden page | Entry with no player access (hiding later removes the access the import gave; un-hiding restores it) |
| Hidden document | Page with no player access (follows later hide/un-hide too) |
| Page document (one way, from Foundry) | Image, PDF or video page of that entry (see below) |
| Map, board, timeline documents | Not synced (use "Open in LegendKeeper"); timeline events can be added from Foundry |
| Map pin linked to a page | Map note linked to that page's entry |
| Order of sibling pages (`rank`) | `sort` of the entries, and separately the subfolders, in a folder (both ways; a page's own content entry sorts first in its folder) |

Foundry allows folders four deep; deeper LegendKeeper pages go into the deepest folder.

### Content conversion

LegendKeeper stores pages as typed blocks; Foundry stores HTML. Headings, paragraphs and text formatting, links, lists, task lists, tables, quotes, callouts, code, rules, images, expandable sections and **secrets** (LegendKeeper secret blocks ↔ Foundry secret sections) convert both ways. **Mentions** of synced pages become `@UUID[...]` links, and Foundry links to synced entries become LegendKeeper mentions. A link whose target isn't synced yet (for example one sent earlier in the same first sync) is kept as `@UUID[...]` text in LegendKeeper, or as a LegendKeeper link in Foundry, and is turned into a real link at the next check once the target is synced on that side; this also repairs pages synced before this was handled. Links to actors, items and unsynced entries stay as `@UUID[...]` text in LegendKeeper so they come back to Foundry intact. Relative links (`@UUID[.pageId]`) to pages of the same entry are understood too. Images in Foundry journals are uploaded to LegendKeeper as assets. An image's title in LegendKeeper is its caption in Foundry v14, and a tooltip in v13, whose editor has no captions.

Blocks HTML can't hold faithfully (infoboxes, meters, key-value lists, collections, embedded maps, column layouts, embeds, text fields) are shown read-only in Foundry in a dashed box and kept unchanged when the Foundry page is edited. Edit those in LegendKeeper.

Every block written to Foundry carries its LegendKeeper block id (`data-lk-id`), and Foundry's editor keeps it, so editing in Foundry updates blocks in place rather than replacing the page.

### Image, PDF and video pages

These pages go to LegendKeeper one way, each as its own tab of the entry's page, so handouts made in Foundry exist in LegendKeeper too:

- **Image page**: the image is uploaded to LegendKeeper as an asset and shown as an image block, with the caption below it.
- **PDF page**: a link to the PDF as your Foundry server serves it. LegendKeeper's API only stores images, so the file itself stays in Foundry, and the link only opens for someone who can reach your Foundry server.
- **Video page**: a YouTube player when the video is on YouTube, otherwise a link like a PDF.

Changing the file, caption or name in Foundry updates the LegendKeeper tab. Edits made to that tab in LegendKeeper are not brought back, and the next Foundry change replaces them. Turn this off with the "Send image and PDF pages to LegendKeeper" setting.

### Conflicts

If a page changed on both sides since the last sync, the "When a page changed in both places" setting picks the winner (LegendKeeper by default). The other version is kept as an extra journal page named "… (Foundry copy …)", which doesn't sync. Pushes use LegendKeeper's `If-Match` versioning, so a LegendKeeper edit made mid-push is never overwritten silently.

## Setup

1. **Install** the module from its manifest URL: `https://github.com/graindotpy/foundrykeeper/releases/latest/download/module.json`, and enable it in your world.
2. **Get an API key** in LegendKeeper: Project Settings → Developers → API Keys, with the **Admin** role. The project owner needs a paid plan. (A Member key can't see hidden pages, so hiding a page in LegendKeeper would look like deleting it.)
3. **Relay** (recommended): deploy [`relay/worker.js`](relay/worker.js) as a Cloudflare Worker (or run [`relay/server.mjs`](relay/server.mjs) anywhere with Node 18+; there's a Dockerfile). Set `ALLOWED_ORIGINS` to the address(es) you open Foundry at, e.g. `https://foundry.example.com,http://192.168.1.10:30000`. If Foundry is served over HTTPS, the relay must be HTTPS too.
4. In Foundry, click **LegendKeeper** at the top of the Journal sidebar (or Configure Settings → FoundryKeeper → Connect LegendKeeper). Paste the key, click Connect, choose the project, fill in the relay URL, and optionally limit the sync to one LegendKeeper page, one journal folder and/or one scene folder. Tick **Sync enabled** and Save.

The first sync imports every LegendKeeper page in scope and uploads every Foundry journal entry and scene in scope. Try it on a copy of your world first.

### One-off copies

The settings window has two buttons that copy everything in scope one way, whether or not ongoing sync is enabled. Items already linked aren't duplicated, nothing is deleted, and each copy only writes to its destination: LegendKeeper → Foundry never sends anything to LegendKeeper (Foundry edits on linked pages are kept and pushed later by ongoing sync).

- **Foundry → LegendKeeper**: a LegendKeeper page for every unlinked journal entry and folder (keeping the folder tree), a map for every scene with an image background, and a pin for every map note on those scenes. Use it to seed a new LegendKeeper project from an existing world.
- **LegendKeeper → Foundry**: a journal entry for every unlinked page (and the latest content for linked ones), and a new scene for every LegendKeeper map, with the map image saved under `worlds/<world>/foundrykeeper/` and its pins as notes. Those scenes stay linked to their LegendKeeper maps afterwards, like scenes made in Foundry. Downloading map images needs the relay (LegendKeeper's image host sends no CORS headers); tiled legacy maps without a single image are skipped.

From the console: `game.foundrykeeper.importToLegendKeeper()` and `game.foundrykeeper.importFromLegendKeeper()`, each taking `{ journals, maps }` to limit what's copied.

Switching the world to a different LegendKeeper project unlinks everything first (after a confirmation); nothing is deleted on either side, and the next sync links the world to the new project as on a first sync.

### Calendar

Configure Settings → FoundryKeeper → **Link calendar** (or `game.foundrykeeper.calendar.configure()`). Pick a LegendKeeper timeline, or create one on any LegendKeeper calendar, and click Link.

- The timeline's calendar becomes the world calendar for every user: months, festival days, leap days, weekdays, eras and LegendKeeper's date formats. With dnd5e, its calendar HUD (Configure Settings → dnd5e → Calendar) and "Set date" dialog use it, and its date display can be set to "LegendKeeper date".
- Foundry world time and LegendKeeper timeline dates are the same number: world time in seconds is the timeline date in minutes × 60.
- The sync keeps a **Current date** event on the timeline. Advancing time in Foundry (dnd5e HUD, combat rounds, macros) moves it; moving it in LegendKeeper sets Foundry's time at the next check. If both changed since the last check, Foundry's date wins. Without a relay the event is re-created instead of moved.
- When you first link, an existing "Current date" event on that timeline sets Foundry's date. Otherwise one is created at Foundry's current date: drag it to where your campaign is, or use **Set the date** in the same window.
- Changing the timeline's calendar in LegendKeeper (or editing a custom calendar) updates Foundry at the next check. Unlinking puts the game system's calendar back; nothing is deleted.

For macros and other modules, `game.foundrykeeper.calendar` has `now()`, `format(minutes, detail)`, `date(minutes)`, `setDate({ year, monthOrdinal, day, hour, minute })`, `toLegendKeeperMinutes(worldTime)`, `fromLegendKeeperMinutes(minutes)`, `calendarId` and `timeline`. The hook `foundrykeeper.calendarChanged` fires when the calendar changes.

### Auto-linking names

FoundryKeeper can turn page names and LegendKeeper **aliases** written in your notes into links, so notes typed quickly become cross-linked in both places.

- **One entry:** "Auto-link names" in a journal sheet's header menu or the entry's right-click menu. **A folder:** right-click it → "Auto-link names in this folder".
- **Everything:** Configure Settings → FoundryKeeper → "Auto-link names". Links every journal entry, and LegendKeeper pages that have no Foundry copy (written in LegendKeeper as mentions, with `If-Match`, so a concurrent LegendKeeper edit is never overwritten). "Count only" shows what would change first.
- **As you write (optional settings):** "Auto-link journal pages when saved" and "Auto-link names in chat messages".

Names link to the journal entry (`@UUID[...]`); a LegendKeeper page with no Foundry entry becomes a LegendKeeper mention link. For synced entries the sync then pushes the new links to LegendKeeper as mentions, so both sides end up linked. Longer names win ("Iron Gate Keep" over "Iron Gate"); names under 3 characters and names shared by two pages are never linked; text that is already a link, code, headings and the read-only LegendKeeper blocks are left alone; a page never links to itself. By default only the first mention of each page is linked on a page (and none if the page already links to it), with matching case; both are settings.

Aliases come from LegendKeeper, so only a GM with an API key matches them; other users match entry names only. In chat, only entries that everyone who sees the message can open are linked.

From the console: `game.foundrykeeper.autoLinkEntry(entry)` and `game.foundrykeeper.autoLinkAll({ foundry, legendKeeper, dryRun })`.

### Timeline events

GMs can add events to a LegendKeeper timeline while playing:

- **Chat:** `/lkevent <what happened>` logs it straight away, linked to the scene you're viewing if that scene is on LegendKeeper. `/lkevent` on its own opens the dialog.
- **Dialog:** "Log timeline event" in the header of a journal entry and in the right-click menu of journal entries, scenes and chat messages (a chat message fills in the event name). Pick the timeline and lane, what the event links to, the precision (year, month, day or time) and whether it's hidden from LegendKeeper members who aren't admins. "New timeline page…" creates a page with a timeline (under the LegendKeeper root, if you set one) and a "From Foundry" lane.
- **Console/macros:** `game.foundrykeeper.logEvent({ name, link, date, precision, hidden })`, where `link` is a synced journal entry or scene.

The date is the in-game date: from the linked LegendKeeper calendar when calendar sync is on (exact, as minutes on the calendar), otherwise Foundry's own calendar date as text (e.g. "Hammer 5, 1492"), which LegendKeeper reads with the timeline's calendar. You can type any other date in the dialog. The last timeline and lane used are remembered for the next event.

Each logged event posts a GM-only chat card with a link to the timeline and a "Remove from timeline" button. A GM whose browser has no API key can still log events: the sync leader's browser makes the call.

### Settings (Configure Settings → FoundryKeeper)

- Check LegendKeeper every N seconds (default 30)
- Sync journals / create maps from scenes / add LegendKeeper pins to scenes / add Foundry notes to LegendKeeper
- When a page is deleted in LegendKeeper: move the entry to a "LegendKeeper (deleted)" folder (default), delete it, or keep it unsynced
- When an entry is deleted in Foundry: delete the LegendKeeper page (default; LegendKeeper keeps it restorable) or keep it
- When a scene is deleted: keep its LegendKeeper map (default) or delete it
- Player access for imported pages (default: none)
- Hide new LegendKeeper pages created from Foundry
- Sync page order within folders (default on)
- Which side wins a conflict (also used when the order changed on both sides)

### Day to day

- **LegendKeeper** button in the Journal sidebar: sync now (shift-click or right-click for the settings and log).
- Journal and scene sheets get **Open in LegendKeeper** in their header menu; journal entries also get **Sync with LegendKeeper now**.
- **Actors can be linked to a LegendKeeper page** for reference: GMs pick **Link to LegendKeeper page** in the actor sheet's header menu (or right-click the actor) and search, or paste a page link. The sheet then offers **Open in LegendKeeper**, and **Open linked journal entry** when that page is synced. Nothing is copied between the actor and the page.
- Right-click an entry, folder or scene → **Toggle LegendKeeper sync** to exclude it.
- `game.foundrykeeper.syncNow()` from the console.

## Limits

- LegendKeeper allows 300 API requests a minute per key (120 writes). The module paces itself under that. A large first import (hundreds of pages) takes a few minutes.
- Only `text` journal pages sync both ways. Image, PDF and video pages go to LegendKeeper only, and PDFs and non-YouTube videos as links to Foundry.
- Foundry always lists subfolders before entries, so page order is kept per kind: entries follow the LegendKeeper order of the entries and folders the order of the folders. Reordering in Foundry moves the page just after its previous entry (or folder) in LegendKeeper. A Foundry folder set to sort alphabetically still shows A–Z; set it to manual to see the LegendKeeper order (folders the sync creates start manual). When existing Foundry content is sent to LegendKeeper for the first time, LegendKeeper takes the order Foundry shows (A–Z in an alphabetical folder). Pages that are new on both sides at once keep each side's order: Foundry's new pages go where Foundry has them and LegendKeeper's where LegendKeeper has them. The order of journal pages within one entry (LegendKeeper document tabs) isn't synced.

## Development

```
npm install
npm test                  # converter, coordinate and calendar unit tests (node:test, linkedom)
./tools/deploy-local.sh   # copy into a Foundry Data/modules/foundrykeeper folder
```

`tests/e2e/e2e.mjs` drives a live Foundry world and a scratch LegendKeeper project through Chromium's DevTools protocol and checks both sides (imports, pushes, edits, renames, folders, page order including a first push of existing Foundry content, scenes, pins, notes, deletions, conflicts, offline changes, editor round-trips, one-off copies both ways, in-flight edits, hidden pages and documents, exclusions, project switching). It creates and deletes data: never point it at a real campaign. See the header of the file for the environment variables.

`tests/e2e/calendar-lk-check.mjs` checks the calendar arithmetic against LegendKeeper's own date resolution (scratch project only), and `tests/e2e/calendar-e2e.mjs` tests calendar sync in a live world.

### Releases

Every merge to `main` publishes a GitHub release automatically (`.github/workflows/release.yml`): it runs the tests, sets the version to `MAJOR.MINOR` from `module.json` plus the workflow's run number (`0.1.12`, `0.1.13`, …), zips the module and attaches `module.json` and the zip. Foundry's manifest URL always points at the latest release, so **Check for Updates** in Foundry's Add-on Modules picks up each merge. To start a new minor or major version, change `version` in `module.json` (only `MAJOR.MINOR` is used). You can also run the workflow by hand from the Actions tab.

Installing from the manifest URL needs the repository to be public: Foundry downloads it without signing in to GitHub.

Code map:

- `scripts/lk-client.js`: LegendKeeper API client (pacing, retries, relay for PATCH, image upload)
- `scripts/convert.js`: LegendKeeper blocks ↔ Foundry HTML
- `scripts/journal-sync.js`: journal structure and content sync
- `scripts/media-pages.js`: image, PDF and video pages → LegendKeeper blocks
- `scripts/map-sync.js`: scenes → maps, pins ↔ notes
- `scripts/lk-calendar.js`: LegendKeeper calendar arithmetic (minutes ↔ dates, formats)
- `scripts/calendar-sync.js`, `scripts/calendar-ui.js`: world calendar, Current date sync, `game.foundrykeeper.calendar`, the calendar window
- `scripts/geometry.js`: map coordinates
- `scripts/autolink.js`: finding names and aliases in HTML and LK blocks; `scripts/autolink-foundry.js`: auto-link actions, settings and menus
- `scripts/engine.js`: leader election, queue, polling, hooks
- `scripts/ui.js`: settings window, sidebar button, header and context menu entries
- `scripts/actor-link.js`: actor → LegendKeeper page links (reference only)
- `relay/`: the PATCH relay (Cloudflare Worker and Node versions)
