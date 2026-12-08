/**
 * Image, PDF and video journal pages -> LegendKeeper (one way).
 *
 * Foundry keeps these pages as a file reference (`src`) plus a caption, not HTML, so they can't
 * round-trip through the HTML converter. Each one becomes its own LK page document whose blocks
 * are generated here:
 *   image page -> an image block (the file uploaded as an LK asset) and the caption below it
 *   PDF page   -> a link to the PDF as Foundry serves it (LK's API stores images only)
 *   video page -> a YouTube embed when the source is YouTube, otherwise a link
 * The page's "source" (what change detection hashes) is a small JSON signature of those fields.
 * LK edits to these documents are never pulled into Foundry; the next Foundry change overwrites them.
 *
 * Pure functions only: no Foundry globals, so the unit tests can run them.
 */

export const MEDIA_PAGE_TYPES = new Set(["image", "pdf", "video"]);

export const isMediaPage = page => MEDIA_PAGE_TYPES.has(page?.type);

/** The fields of a media page that reach LK, as a stable string (hashed to detect changes). */
export function mediaSignature(page) {
  return JSON.stringify({
    t: page.type,
    n: page.name ?? "",
    s: page.src ?? "",
    c: page.image?.caption ?? "",
  });
}

/** File name without folders, query or extension, for labels ("handouts/Map%20of%20X.pdf" -> "Map of X"). */
export function fileLabel(src) {
  const last = String(src ?? "").split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? "";
  let name = last;
  try { name = decodeURIComponent(last); } catch { /* keep as is */ }
  return name.replace(/\.[A-Za-z0-9]{2,5}$/, "");
}

/** A YouTube video id, or null. */
export function youtubeId(src) {
  let u;
  try { u = new URL(src); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, "");
  if (host === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
  if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") return u.searchParams.get("v");
    const m = u.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/);
    return m ? m[1] : null;
  }
  return null;
}

const para = (content, extra = {}) => ({ kind: "paragraph", ...extra, content });

/**
 * LK blocks for a media page. `absoluteUrl(src)` turns a Foundry-relative path into a full URL
 * (the Foundry server's address). Image blocks carry the Foundry `src` as their url: the caller
 * uploads it and swaps in the LK asset URL (mapImageUrls), or replaces it with a note if that fails.
 */
export function mediaPageBlocks(page, { absoluteUrl = s => s } = {}) {
  const src = page.src ?? "";
  const caption = (page.image?.caption ?? "").trim();
  const name = page.name || fileLabel(src) || "File";
  if (!src) return [para([{ text: `(empty ${page.type} page in Foundry)`, italic: true }])];

  if (page.type === "image") {
    const blocks = [{ kind: "image", url: src, alt: (caption || name).slice(0, 500) }];
    if (caption) blocks.push(para([{ text: caption, italic: true }], { align: "center" }));
    return blocks;
  }

  const url = absoluteUrl(src);
  if (page.type === "video") {
    const yt = youtubeId(url);
    if (yt) return [{ kind: "embed", provider: "youtube", url: `https://www.youtube.com/watch?v=${yt}`, title: name.slice(0, 256), isTitleHidden: false }];
    return [para([{ text: "Video: " }, { text: name, link: url }])];
  }
  // pdf
  return [
    para([{ text: "PDF: " }, { text: name, link: url }]),
    para([{ text: "Opens from Foundry, so it needs access to the Foundry server.", italic: true }]),
  ];
}
