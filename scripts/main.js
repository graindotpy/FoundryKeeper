/**
 * FoundryKeeper: keep Foundry VTT journals and scenes in step with a LegendKeeper project.
 * See README.md for the sync model.
 */
import { MODULE_ID, registerSettings, flag } from "./settings.js";
import { SyncEngine } from "./engine.js";
import { registerCalendarSettings, calendarApi } from "./calendar-sync.js";
import { registerCalendarMenu, openCalendarConfig } from "./calendar-ui.js";
import { registerPinVisibility } from "./pin-visibility.js";
import { registerTemplatePicker } from "./templates.js";
import { registerMenu, registerDirectoryButton, registerDocumentControls, FoundryKeeperConfig } from "./ui.js";
import { AutoLinker } from "./autolink-foundry.js";
import { registerStatusPanel, FoundryKeeperStatus } from "./status-panel.js";
import { registerActorLinks } from "./actor-link.js";
import { LegendKeeperSearch, registerSearchKeybinding, registerSearchButton } from "./search.js";
import { registerTimelineControls, logEvent, LogEventDialog, onSocket as onTimelineSocket } from "./timeline.js";

const SOCKET = `module.${MODULE_ID}`;
let engine;
let autoLinker;
let refreshTimer;
const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => engine?.refresh(), 250); };

function init() {
  engine = new SyncEngine();
  registerSettings(refreshSoon);
  registerCalendarSettings();
  registerMenu();
  registerCalendarMenu();
  registerDirectoryButton();
  registerDocumentControls();
  autoLinker = new AutoLinker(engine);
  autoLinker.registerSettings();
  autoLinker.registerControls();
  registerPinVisibility();
  registerTemplatePicker();
  registerStatusPanel();
  registerActorLinks();
  registerSearchButton();
  // keybindings can only be registered during init
  if (!game.ready) registerSearchKeybinding();
  registerTimelineControls();
  game.foundrykeeper = {
    engine,
    FoundryKeeperConfig,
    /** In-game dates in LegendKeeper's calendar (see scripts/calendar-sync.js). */
    calendar: Object.defineProperties(calendarApi, {
      /** Link the world to an LK timeline { resourceId, documentId } (null unlinks). GM with an API key. */
      link: { value: timeline => engine.calendar.link(timeline, engine.client ?? engine.makeClient()) },
      /** Timelines in the linked LK project. */
      listTimelines: { value: () => engine.calendar.listTimelines(engine.client ?? engine.makeClient()) },
      /** Open the calendar settings window. */
      configure: { value: () => openCalendarConfig() },
    }),
    /** Open the sync status panel (queue, errors, conflicts). */
    openStatus() { return FoundryKeeperStatus.show(); },
    /** Open the LegendKeeper search window, optionally with a query already run. */
    search(query) { return LegendKeeperSearch.open(query); },
    /** Run a full sync now (on whichever GM client is the sync leader). */
    syncNow() {
      if (engine.running) return engine.syncNow();
      if (SyncEngine.leader()) { game.socket.emit(SOCKET, { type: "syncNow" }); ui.notifications.info("FoundryKeeper: asked the sync leader to sync."); }
      else ui.notifications.warn("FoundryKeeper: no GM with a LegendKeeper API key is online.");
    },
    /** One-off copy of everything in scope from Foundry to LegendKeeper (journals, scenes, notes). */
    importToLegendKeeper(options) { return engine.bulkCopy("toLk", options); },
    /** One-off copy of everything in scope from LegendKeeper to Foundry (pages, and maps as scenes). */
    importFromLegendKeeper(options) { return engine.bulkCopy("fromLk", options); },
    autoLinker,
    /** Turn page names and LK aliases in a journal entry into links. */
    autoLinkEntry(entry) { return autoLinker.linkEntry(entry); },
    /** Auto-link every journal entry, and LK pages with no Foundry copy. Options: { foundry, legendKeeper, dryRun, resourceIds }. */
    autoLinkAll(options) { return autoLinker.linkAll(options); },
    /**
     * Add an event to a LegendKeeper timeline, dated by the in-game calendar.
     * e.g. game.foundrykeeper.logEvent({ name: "The mill burned", link: game.journal.getName("Millbrook") })
     */
    logEvent,
    /** Open the Log timeline event dialog. */
    openLogEvent(prefill) { return new LogEventDialog(prefill).render(true); },
    /** Pull/push one journal entry straight away. */
    syncEntry(entry) {
      if (!engine.running) return this.syncNow();
      if (!game.settings.get(MODULE_ID, "syncJournals")) return ui.notifications.warn("FoundryKeeper: journal sync is turned off in the settings.");
      return engine.enqueue(`sync "${entry.name}"`, async () => {
        if (!flag(entry, "resourceId")) return engine.journals.pushEntryCreate(entry);
        const ctx = engine.journals.converterContext();
        for (const p of entry.pages) if (flag(p, "documentId")) await engine.journals.syncPage(p, { ctx });
      });
    },
  };
}

async function ready() {
  engine.registerHooks();
  autoLinker.registerHooks();
  game.socket.on(SOCKET, msg => {
    if (msg?.type === "syncNow" && engine.running) engine.syncNow();
    else onTimelineSocket(msg);
  });
  await engine.refresh();
  if (game.user.isGM && !engine.isConfigured() && !game.user.getFlag(MODULE_ID, "welcomed")) {
    ui.notifications.info("FoundryKeeper: open the LegendKeeper button in the Journal sidebar to connect your LegendKeeper project.");
    await game.user.setFlag(MODULE_ID, "welcomed", true);
  }
}

// Normal load: Foundry runs init/ready. When the script is injected into a running game (tests), run both now.
if (globalThis.game?.ready) { init(); ui.journal?.render(); ready(); }
else { Hooks.once("init", init); Hooks.once("ready", ready); }
