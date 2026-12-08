/**
 * Minimal LegendKeeper REST API (v3) client for the browser.
 * The API sends `Access-Control-Allow-Origin: *`, so the GM's browser calls it directly.
 * Paces requests under LK's per-key limits (300/min overall, 120/min writes) and retries 429/5xx.
 */

export const LK_BASE = "https://www.legendkeeper.com/api/v3";
export const LK_APP = "https://www.legendkeeper.com/a";

export class LKError extends Error {
  constructor(status, body, method, path) {
    super(`LegendKeeper ${method} ${path} -> ${status} ${body?.code ?? ""}: ${body?.message ?? ""}`);
    this.status = status;
    this.code = body?.code;
    this.body = body;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class LKClient {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey
   * @param {string} [opts.projectId]
   * @param {Function} [opts.fetch]  injectable for tests
   * @param {number} [opts.readGapMs]  minimum gap between any two requests
   * @param {number} [opts.writeGapMs] minimum gap between two writes
   */
  constructor({ apiKey, projectId, relayUrl, fetch: f, readGapMs = 220, writeGapMs = 560 } = {}) {
    this.apiKey = apiKey;
    // LK's CORS allows every method but PATCH; PATCH goes through a relay (see relay/) when one is set.
    this.relayRoot = relayUrl ? relayUrl.replace(/\/+$/, "") : null;
    this.relayBase = this.relayRoot ? this.relayRoot + "/api/v3" : null;
    this.projectId = projectId;
    this._fetch = f ?? globalThis.fetch.bind(globalThis);
    this.readGapMs = readGapMs;
    this.timeoutMs = 30000;
    this.writeGapMs = writeGapMs;
    this._nextAny = 0;
    this._nextWrite = 0;
    this._chain = Promise.resolve();
    this.stats = { requests: 0, writes: 0, retries: 0 };
  }

  /** Serialise pacing so concurrent callers still respect the gaps. */
  _slot(isWrite) {
    const p = this._chain.then(async () => {
      const now = Date.now();
      const at = Math.max(now, this._nextAny, isWrite ? this._nextWrite : 0);
      if (at > now) await sleep(at - now);
      const t = Date.now();
      this._nextAny = t + this.readGapMs;
      if (isWrite) this._nextWrite = t + this.writeGapMs;
    });
    this._chain = p.catch(() => {});
    return p;
  }

  /** Can this client send PATCH (renames, map images, pin moves)? */
  get canPatch() { return !!this.relayBase || typeof window === "undefined"; }

  p(path) {
    if (!this.projectId) throw new Error("FoundryKeeper: no LegendKeeper project selected");
    return `/projects/${this.projectId}${path}`;
  }

  async request(method, path, { body, query, headers = {}, raw = false, retries = 4 } = {}) {
    const isWrite = method !== "GET";
    if (method === "PATCH" && !this.canPatch) {
      throw new LKError(0, { code: "RELAY_REQUIRED", message: "LegendKeeper does not allow PATCH from browsers; set a relay URL" }, method, path);
    }
    let url = (method === "PATCH" && this.relayBase ? this.relayBase : LK_BASE) + path;
    if (query) {
      const q = Object.entries(query).filter(([, v]) => v !== undefined && v !== null);
      if (q.length) url += "?" + q.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    }
    // a network failure may hide a write that went through: only retry those for idempotent requests
    const idempotent = method === "GET" || method === "PUT" || method === "DELETE" ||
      Object.keys(headers).some(h => h.toLowerCase() === "idempotency-key");
    for (let attempt = 0; ; attempt++) {
      await this._slot(isWrite);
      this.stats.requests++;
      if (isWrite) this.stats.writes++;
      let res;
      try {
        res = await this._fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...headers,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (attempt < retries && idempotent) { this.stats.retries++; await sleep(1000 * 2 ** attempt); continue; }
        throw err;
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < retries) {
          this.stats.retries++;
          const ra = Number(res.headers.get("retry-after"));
          await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 1500 * 2 ** attempt);
          continue;
        }
      }
      if (raw) return res;
      let text;
      try { text = await res.text(); } // the timeout also covers a stalled body
      catch (err) {
        if (attempt < retries && idempotent) { this.stats.retries++; await sleep(1000 * 2 ** attempt); continue; }
        throw err;
      }
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { message: text }; }
      if (!res.ok) throw new LKError(res.status, json, method, path);
      if (json && typeof json === "object" && !Array.isArray(json)) {
        const etag = res.headers.get("etag");
        if (etag) Object.defineProperty(json, "_etag", { value: etag, enumerable: false });
        // a replayed idempotent write: the body is the first attempt's result, not this request's
        if (res.headers.get("idempotent-replay")) Object.defineProperty(json, "_replay", { value: true, enumerable: false });
      }
      return json;
    }
  }

  get(path, opts) { return this.request("GET", path, opts); }
  post(path, body, opts = {}) { return this.request("POST", path, { ...opts, body }); }
  patch(path, body, opts = {}) { return this.request("PATCH", path, { ...opts, body }); }
  put(path, body, opts = {}) { return this.request("PUT", path, { ...opts, body }); }
  del(path, opts) { return this.request("DELETE", path, opts); }

  // ---- projects
  listProjects() { return this.get("/projects").then(r => r.data); }
  getProject() { return this.get(this.p("")); }

  // ---- resources
  async listAllResources(parentId) {
    const out = [];
    let cursor;
    do {
      const r = await this.get(this.p("/resources"), { query: { limit: 100, cursor, parentId } });
      out.push(...r.data);
      cursor = r.hasMore ? r.nextCursor : null;
    } while (cursor);
    return out;
  }
  getResource(id) { return this.get(this.p(`/resources/${id}`)); }
  createResource(params, idempotencyKey) {
    return this.post(this.p("/resources"), params, idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {});
  }
  updateResource(id, params) { return this.patch(this.p(`/resources/${id}`), params); }
  moveResource(id, parentId) { return this.post(this.p(`/resources/${id}/move`), { parentId: parentId ?? null }); }
  /** Every template in the project (resources under LK's `templates` root, at any depth). */
  async listTemplates() {
    const out = [];
    let cursor;
    do {
      const r = await this.get(this.p("/templates"), { query: { limit: 100, cursor } });
      out.push(...r.data);
      cursor = r.hasMore ? r.nextCursor : null;
    } while (cursor);
    return out;
  }
  /** Create a resource as a copy of a template (its fields, properties and documents). */
  createResourceFromTemplate(params, idempotencyKey) {
    return this.post(this.p("/resources/from-template"), params, idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {});
  }
  /** Reorder among siblings: `{ after }` or `{ before }` a sibling id (the parent stays). */
  reorderResource(id, anchor) { return this.post(this.p(`/resources/${id}/move`), anchor); }
  deleteResource(id, cascade = false) { return this.del(this.p(`/resources/${id}`), { query: cascade ? { cascade: "true" } : undefined }); }

  // ---- documents
  createDocument(resourceId, params, idempotencyKey) {
    return this.post(this.p(`/resources/${resourceId}/docs`), params, idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {});
  }
  getDocument(resourceId, docId) { return this.get(this.p(`/resources/${resourceId}/docs/${docId}`)); }
  updateDocument(resourceId, docId, params) { return this.patch(this.p(`/resources/${resourceId}/docs/${docId}`), params); }
  deleteDocument(resourceId, docId) { return this.del(this.p(`/resources/${resourceId}/docs/${docId}`)); }
  getBlocks(resourceId, docId) { return this.get(this.p(`/resources/${resourceId}/docs/${docId}/blocks`)); }
  /** Replace a page document. With `ifMatch`, LK answers 412 if the document changed since that version. */
  putBlocks(resourceId, docId, blocks, ifMatch) {
    return this.put(this.p(`/resources/${resourceId}/docs/${docId}/blocks`), { blocks },
      ifMatch ? { headers: { "If-Match": ifMatch } } : {});
  }

  // ---- map features
  listFeatures(resourceId, docId) { return this.get(this.p(`/resources/${resourceId}/docs/${docId}/features`)).then(r => r.data); }
  createFeature(resourceId, docId, params) { return this.post(this.p(`/resources/${resourceId}/docs/${docId}/features`), params); }
  updateFeature(resourceId, docId, featureId, params) { return this.patch(this.p(`/resources/${resourceId}/docs/${docId}/features/${featureId}`), params); }
  deleteFeature(resourceId, docId, featureId) { return this.del(this.p(`/resources/${resourceId}/docs/${docId}/features/${featureId}`)); }

  // ---- timelines (documents of type `time`)
  listLanes(resourceId, docId) { return this.get(this.p(`/resources/${resourceId}/docs/${docId}/lanes`)).then(r => r.data); }
  createLane(resourceId, docId, params) { return this.post(this.p(`/resources/${resourceId}/docs/${docId}/lanes`), params); }
  createEvent(resourceId, docId, params, idempotencyKey) {
    return this.post(this.p(`/resources/${resourceId}/docs/${docId}/events`), params, idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {});
  }
  updateEvent(resourceId, docId, eventId, params) { return this.patch(this.p(`/resources/${resourceId}/docs/${docId}/events/${eventId}`), params); }
  getEvent(resourceId, docId, eventId) { return this.get(this.p(`/resources/${resourceId}/docs/${docId}/events/${eventId}`)); }
  deleteEvent(resourceId, docId, eventId) { return this.del(this.p(`/resources/${resourceId}/docs/${docId}/events/${eventId}`)); }

  // ---- assets
  /**
   * Upload an image Blob and create an image asset. Returns the Asset ({id, url, width, height}).
   * @param {Blob} blob  image/png, image/jpeg, image/gif or image/webp
   */
  async uploadImage(blob, name) {
    const contentType = blob.type === "image/jpg" ? "image/jpeg" : blob.type;
    const up = await this.post(this.p("/assets/uploads"), { contentType, contentLength: blob.size });
    const res = await this._fetch(up.uploadUrl, { method: up.method || "PUT", headers: up.headers, body: blob, signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new LKError(res.status, { message: "image upload to storage failed" }, "PUT", "uploadUrl");
    return this.post(this.p("/assets/images"), { uploadKey: up.uploadKey, name: String(name || "image").slice(0, 200) });
  }

  /**
   * Download an LK asset (image). assets.legendkeeper.com sends no CORS headers, so browsers fetch
   * through the relay's /asset endpoint.
   */
  async downloadAsset(url) {
    if (!/^https:\/\/assets\.legendkeeper\.com\//.test(url)) throw new Error(`not an LK asset URL: ${url}`);
    let target = url;
    if (typeof window !== "undefined") {
      if (!this.relayRoot) throw new LKError(0, { code: "RELAY_REQUIRED", message: "downloading LK images needs the relay" }, "GET", url);
      target = `${this.relayRoot}/asset?url=${encodeURIComponent(url)}`;
    }
    const res = await this._fetch(target, { signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new LKError(res.status, { message: "asset download failed" }, "GET", url);
    return res.blob();
  }

  appUrl(resourceId, documentId) {
    let u = `${LK_APP}/${this.projectId}/${resourceId ?? ""}`;
    if (documentId) u += `/${documentId}`;
    return u;
  }
}

/** A cuid2-shaped id LK accepts for client-chosen ids: a lowercase letter + 23 lowercase alphanumerics. */
export function newLkId() {
  const a = "abcdefghijklmnopqrstuvwxyz";
  const an = a + "0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let s = a[bytes[0] % 26];
  for (let i = 1; i < 24; i++) s += an[bytes[i] % 36];
  return s;
}
