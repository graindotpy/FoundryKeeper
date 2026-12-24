---
category: Campaign notes
audience: GM
---

# FoundryKeeper

Keeps your Foundry world and your LegendKeeper project in step. Write notes in either place and they show up in the other; your scenes appear as LegendKeeper maps, with pins and map notes linked both ways.

## What it's for

If you plan your campaign in LegendKeeper and run it in Foundry, you normally end up copying notes between the two. FoundryKeeper does that for you:

- **Notes sync both ways.** A LegendKeeper page is a Foundry journal entry and the other way round. Edits, renames, moving things between folders and deleting all follow. Secret blocks stay secret.
- **Scenes become LegendKeeper maps.** Each scene with a background image gets a matching LegendKeeper map.
- **Pins become map notes.** A pin on a LegendKeeper map shows up on the scene as a map note that opens the right journal entry, and notes you add on the scene become pins. Moving one moves the other.
- **One calendar.** Optionally, the in-game date in Foundry and your LegendKeeper timeline stay the same.
- **Search LegendKeeper from Foundry**, and **log events to a timeline** as they happen in play.

## Before you start

You need:

- a **LegendKeeper API key** with the **Admin** role (in LegendKeeper: Project Settings → Developers → API Keys; the project owner needs a paid plan);
- the **relay** address, if one is set up for you. It's optional but recommended: without it, renames don't reach LegendKeeper and maps get no image.

Try it on a copy of your world first: the first sync copies everything in both directions.

## Setting it up

1. Click the **LegendKeeper** button at the top of the Journal sidebar.
2. Paste your API key and click **Connect**, then choose your LegendKeeper project.
3. Fill in the relay address if you have one.
4. Optionally limit the sync to one LegendKeeper page (and what's under it), one journal folder and one scene folder. This is a good way to keep player-facing notes and prep separate.
5. Tick **Sync enabled** and click **Save**.

The first sync brings in every LegendKeeper page and sends every journal entry and scene. A big project can take a few minutes.

## Day to day

- Just write. Changes in Foundry go to LegendKeeper within seconds, and LegendKeeper changes appear in Foundry within about 30 seconds (straight away when you open the entry).
- The **LegendKeeper** button syncs right now. Shift-click or right-click it for the settings and the sync log.
- Journal entries and scenes have **Open in LegendKeeper** in their header menu.
- **Links between notes come along.** A Foundry link to another synced journal entry becomes a LegendKeeper link, and the other way round. If the linked page isn't synced yet, for example because it's sent later in the same first sync, the link turns into a proper link on its own once it is (usually within a minute). Pages from earlier syncs that still show Foundry's link code in LegendKeeper are fixed the same way. Links LegendKeeper can't show, such as links to actors or items, stay as Foundry's link code there so they still work when they come back to Foundry.
- Right-click an entry, folder or scene and choose **Toggle LegendKeeper sync** to keep it out of the sync, such as private GM notes.
- The sync runs in a GM's browser, so it only happens while a GM with an API key is logged in. Anything changed while nobody was online catches up next time.

### Searching LegendKeeper

Press **Ctrl+K** (or the magnifying glass at the top of the Journal sidebar) and start typing. It searches page names, aliases and text. **Enter** opens the matching journal entry; **Shift+Enter** opens the page in LegendKeeper.

### Logging what happened on a timeline

Type `/lkevent The mill burned down` in chat and it's added to your LegendKeeper timeline, dated with today's in-game date and linked to the scene you're on. Type just `/lkevent` (or choose **Log timeline event** on a journal entry, scene or chat message) to pick the timeline, what it links to and whether players can see it. Each logged event gets a GM-only chat card with a link and a **Remove from timeline** button.

### Keeping the calendar in step

Open **Configure Settings → [Grainserver] FoundryKeeper → Link calendar** and pick a LegendKeeper timeline (or create one). Its calendar becomes Foundry's calendar, and a **Current date** event on the timeline follows the in-game date. Advance time in Foundry and the event moves; drag the event in LegendKeeper and Foundry's date changes.

### Auto-linking names

FoundryKeeper can turn names of people, places and things in your notes into links to their pages, including LegendKeeper aliases. Right-click an entry or folder and choose **Auto-link names**, or do the whole world from **Configure Settings → [Grainserver] FoundryKeeper → Auto-link names** ("Count only" shows what would change first). Only the first mention on a page is linked.

### Linking actors to pages

On an actor's sheet, choose **Link to LegendKeeper page** from the header menu. The sheet then has **Open in LegendKeeper** and, if the page is synced, **Open linked journal entry**. Handy for NPCs with a write-up in LegendKeeper.

### Starting a new campaign

The settings window has two one-off copy buttons: **Foundry → LegendKeeper** fills a new LegendKeeper project from an existing world, and **LegendKeeper → Foundry** builds journals and scenes (with pins as notes) from an existing LegendKeeper project. Nothing is deleted on either side.

## Settings

Under **Configure Settings → [Grainserver] FoundryKeeper**:

- **Check LegendKeeper every (seconds)**: how often it looks for LegendKeeper changes (default 30).
- **Sync journals**, **Create LegendKeeper maps from scenes**, **Add LegendKeeper pins to scenes**, **Add Foundry map notes to LegendKeeper**: switch each part on or off.
- **Send image and PDF pages to LegendKeeper**: handouts made in Foundry also appear in LegendKeeper (one way only).
- **Sync page order**: keeps the order of pages in folders the same in both. When you first send an existing Foundry journal to LegendKeeper, LegendKeeper takes the order Foundry shows (A to Z in a folder sorted alphabetically). After that, a reorder on either side is copied to the other, and if both sides were reordered at once, the conflict setting below decides.
- **When a page is deleted in LegendKeeper**: move the entry to a "LegendKeeper (deleted)" folder (default), delete it, or keep it.
- **When a journal entry is deleted in Foundry**: delete the LegendKeeper page (default; LegendKeeper can still restore it) or keep it.
- **When a scene is deleted in Foundry**: keep its LegendKeeper map (default) or delete it.
- **Player access to imported pages**: what players can see of pages brought in from LegendKeeper (default: nothing). Pages hidden in LegendKeeper are always hidden from players.
- **Hide new LegendKeeper pages**: pages created from Foundry start hidden in LegendKeeper.
- **When a page changed in both places**: which side wins (LegendKeeper by default). The other version is kept as an extra page, so nothing is lost.
- **Auto-link: match case**, **Auto-link: every mention**, **Auto-link journal pages when saved**, **Auto-link names in chat messages**: how auto-linking behaves.

## Good to know

- Only text pages sync both ways. Image, PDF and video pages go to LegendKeeper only.
- Very large scene images (bigger than about 100 megapixels, or more than 12,288 pixels on a side) are shrunk automatically before they go to LegendKeeper, because LegendKeeper accepts them but then shows a blank map. Your Foundry scene keeps the full-size image, and pins still line up. Maps already sent at full size are sent again, shrunk, on the next sync.
- Some LegendKeeper blocks (infoboxes, columns, embeds...) show in Foundry in a dashed box and can only be edited in LegendKeeper.
- LegendKeeper boards and timelines themselves aren't copied into Foundry; use **Open in LegendKeeper**.
- **Scenes with several levels** (Foundry v14) get one LegendKeeper map. It shows the level the scene opens on, and the map notes from every level appear on it as pins. Pins added in LegendKeeper show on every level in Foundry.
- **Scenes with an image offset** had their map notes and pins out of line with each other before version 0.2. The first sync after updating lines them up once: notes that came from LegendKeeper move in Foundry, and pins that came from Foundry move in LegendKeeper (if **Add Foundry map notes to LegendKeeper** is on). If you had moved some by hand to make up for it, check those scenes.
- **Image captions** (Foundry v14) sync as the image's title in LegendKeeper, and titled images from LegendKeeper show the title as a caption in Foundry.
- **Linking a calendar doesn't count as time passing.** When you first link one, Foundry's date jumps to LegendKeeper's, but characters don't recover anything from the jump. Moving the date in LegendKeeper after that does count, just like advancing time in Foundry.
- It works with Foundry v13 and v14, and with any game system.
