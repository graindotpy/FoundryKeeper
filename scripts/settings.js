export const MODULE_ID = "foundrykeeper";
/** Passed in Foundry write options so our own hooks ignore writes made by the sync. */
export const syncOpt = () => ({ foundrykeeper: true });

export const S = {
  apiKey: "apiKey",
  enabled: "enabled",
  projectId: "projectId",
  lkRootId: "lkRootId",
  syncFolderId: "syncFolderId",
  sceneFolderId: "sceneFolderId",
  mapsParentId: "mapsParentId",
  pollSeconds: "pollSeconds",
  syncJournals: "syncJournals",
  syncMediaPages: "syncMediaPages",
  syncScenes: "syncScenes",
  syncPins: "syncPins",
  pushNotes: "pushNotes",
  syncOrder: "syncOrder",
  lkDeleteAction: "lkDeleteAction",
  foundryDeleteAction: "foundryDeleteAction",
  sceneDeleteAction: "sceneDeleteAction",
  playerOwnership: "playerOwnership",
  createHidden: "createHidden",
  conflictPolicy: "conflictPolicy",
  state: "state",
  relayUrl: "relayUrl",
  timeline: "timeline",
};

const L = key => `FOUNDRYKEEPER.Settings.${key}`;

export function registerSettings(onChange) {
  const reg = (key, data) => game.settings.register(MODULE_ID, key, {
    name: L(`${key}.Name`), hint: L(`${key}.Hint`), ...data,
  });
  // Per browser: the API key never leaves the GM's machine (world settings are sent to every client).
  reg(S.apiKey, { scope: "client", config: false, type: String, default: "", onChange });
  reg(S.enabled, { scope: "world", config: false, type: Boolean, default: false, onChange });
  reg(S.projectId, { scope: "world", config: false, type: String, default: "", onChange });
  reg(S.lkRootId, { scope: "world", config: false, type: String, default: "", onChange });
  reg(S.syncFolderId, { scope: "world", config: false, type: String, default: "", onChange });
  reg(S.sceneFolderId, { scope: "world", config: false, type: String, default: "", onChange });
  reg(S.mapsParentId, { scope: "world", config: false, type: String, default: "" });
  reg(S.relayUrl, { scope: "world", config: false, type: String, default: "", onChange });
  // last timeline + lane used by "Log timeline event": { resourceId, documentId, laneId }
  reg(S.timeline, { scope: "world", config: false, type: Object, default: {} });
  reg(S.state, { scope: "world", config: false, type: Object, default: {} });

  reg(S.pollSeconds, { scope: "world", config: true, type: Number, default: 30, range: { min: 10, max: 600, step: 5 }, onChange });
  reg(S.syncJournals, { scope: "world", config: true, type: Boolean, default: true, onChange });
  reg(S.syncMediaPages, { scope: "world", config: true, type: Boolean, default: true, onChange });
  reg(S.syncOrder, { scope: "world", config: true, type: Boolean, default: true, onChange });
  reg(S.syncScenes, { scope: "world", config: true, type: Boolean, default: true, onChange });
  reg(S.syncPins, { scope: "world", config: true, type: Boolean, default: true, onChange });
  reg(S.pushNotes, { scope: "world", config: true, type: Boolean, default: true, onChange });
  reg(S.lkDeleteAction, {
    scope: "world", config: true, type: String, default: "archive",
    choices: { archive: L("lkDeleteAction.archive"), delete: L("lkDeleteAction.delete"), ignore: L("lkDeleteAction.ignore") },
  });
  reg(S.foundryDeleteAction, {
    scope: "world", config: true, type: String, default: "delete",
    choices: { delete: L("foundryDeleteAction.delete"), ignore: L("foundryDeleteAction.ignore") },
  });
  reg(S.sceneDeleteAction, {
    scope: "world", config: true, type: String, default: "ignore",
    choices: { delete: L("sceneDeleteAction.delete"), ignore: L("sceneDeleteAction.ignore") },
  });
  reg(S.playerOwnership, {
    scope: "world", config: true, type: Number, default: 0,
    choices: { 0: "OWNERSHIP.NONE", 1: "OWNERSHIP.LIMITED", 2: "OWNERSHIP.OBSERVER" },
  });
  reg(S.createHidden, { scope: "world", config: true, type: Boolean, default: false });
  reg(S.conflictPolicy, {
    scope: "world", config: true, type: String, default: "lk",
    choices: { lk: L("conflictPolicy.lk"), foundry: L("conflictPolicy.foundry") },
  });
}

export const get = key => game.settings.get(MODULE_ID, key);
export const set = (key, value) => game.settings.set(MODULE_ID, key, value);

export const flags = doc => doc?.flags?.[MODULE_ID] ?? {};
export const flag = (doc, key) => flags(doc)[key];
