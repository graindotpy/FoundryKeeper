/**
 * "New page from an LK template": adds a LegendKeeper template picker to Foundry's
 * "Create Journal Entry" dialog. Picking one sets flags.foundrykeeper.templateId on the new entry;
 * the sync leader then makes the LK page from that template and fills the entry from it
 * (JournalSync.pushEntryFromTemplate).
 */
import { MODULE_ID, S, get } from "./settings.js";
import { dropFlags } from "./compat.js";
import { LKClient } from "./lk-client.js";
import { escapeHtml } from "./convert.js";

const CACHE_MS = 5 * 60 * 1000;
let cache = null; // { projectId, at, list: Promise<{id, name, depth}[]> }

/** The project's templates, nested ones indented under their parent template. Cached for a few minutes. */
export function listTemplates({ force = false } = {}) {
  const projectId = get(S.projectId);
  const apiKey = game.settings.get(MODULE_ID, S.apiKey);
  if (!projectId || !apiKey) return Promise.resolve([]);
  if (!force && cache && cache.projectId === projectId && Date.now() - cache.at < CACHE_MS) return cache.list;
  const list = new LKClient({ apiKey, projectId }).listTemplates().then(orderTemplates);
  cache = { projectId, at: Date.now(), list };
  list.catch(() => { if (cache?.list === list) cache = null; });
  return list;
}

/** Tree order: each template followed by its nested templates; siblings by rank, then name. */
export function orderTemplates(all) {
  const ids = new Set(all.map(t => t.id));
  const kids = new Map();
  for (const t of all) {
    const pid = ids.has(t.parentId) ? t.parentId : null;
    if (!kids.has(pid)) kids.set(pid, []);
    kids.get(pid).push(t);
  }
  const out = [];
  const walk = (pid, depth) => {
    const list = (kids.get(pid) ?? []).sort((a, b) => String(a.rank ?? "").localeCompare(String(b.rank ?? "")) || a.name.localeCompare(b.name));
    for (const t of list) { out.push({ id: t.id, name: t.name, depth }); if (depth < 10) walk(t.id, depth + 1); }
  };
  walk(null, 0);
  return out;
}

/** LK's default name for a page made from a template: the template's name with the word "Template" removed. */
export function nameFromTemplate(name) {
  return String(name ?? "").replace(/\btemplate\b/gi, " ").replace(/\s+/g, " ").replace(/^[\s:\-–—]+|[\s:\-–—]+$/g, "");
}

export function registerTemplatePicker() {
  // The dialog is created in Document.createDialog; mark the call so the render hook knows it is ours.
  let pending = 0;
  const cls = CONFIG.JournalEntry.documentClass;
  const original = cls.createDialog;
  cls.createDialog = async function (...args) {
    pending++;
    try { return await original.apply(this, args); }
    finally { pending--; }
  };

  Hooks.on("renderDialogV2", (app, element) => {
    if (!pending || !game.user.isGM || !get(S.enabled) || !get(S.syncJournals)) return;
    const root = element instanceof HTMLElement ? element : element?.[0];
    const form = root?.tagName === "FORM" ? root : root?.querySelector("form");
    if (!form || form.querySelector(".fk-template-picker") || !form.querySelector('input[name="name"]')) return;
    if (!game.settings.get(MODULE_ID, S.apiKey)) return;
    injectPicker(app, form);
  });

  // "None" in the picker leaves an empty flag behind; drop it.
  Hooks.on("preCreateJournalEntry", (doc, data) => {
    const f = data.flags?.[MODULE_ID];
    if (f && "templateId" in f && !f.templateId) doc.updateSource(dropFlags("templateId"));
  });
}

function injectPicker(app, form) {
  const nameInput = form.querySelector('input[name="name"]');
  const group = document.createElement("div");
  group.className = "form-group fk-template-picker";
  group.innerHTML = `
    <label>LegendKeeper template</label>
    <div class="form-fields">
      <select name="flags.${MODULE_ID}.templateId" disabled><option value="">Loading…</option></select>
    </div>
    <p class="hint">The page is made in LegendKeeper from this template, then synced here.</p>`;
  const anchor = nameInput.closest(".form-group") ?? nameInput;
  anchor.after(group);
  const select = group.querySelector("select");

  // Fill in the name from the template while the GM hasn't typed one.
  let typed = !!nameInput.value;
  nameInput.addEventListener("input", () => { typed = !!nameInput.value; });
  select.addEventListener("change", () => {
    if (typed) return;
    const opt = select.selectedOptions[0];
    nameInput.value = select.value ? nameFromTemplate(opt?.dataset.name) : "";
  });

  listTemplates().then(list => {
    if (!list.length) { group.remove(); app.setPosition?.({ height: "auto" }); return; }
    select.innerHTML = `<option value="">None (blank page)</option>` + list.map(t =>
      `<option value="${escapeHtml(t.id)}" data-name="${escapeHtml(t.name)}">${" ".repeat(t.depth)}${escapeHtml(t.name)}</option>`).join("");
    select.disabled = false;
    app.setPosition?.({ height: "auto" });
  }).catch(err => {
    console.warn("FoundryKeeper | could not list LegendKeeper templates", err);
    select.innerHTML = `<option value="">Could not load templates</option>`;
  });
}
