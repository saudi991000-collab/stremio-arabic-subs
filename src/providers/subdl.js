import { HttpError, limiterFor, safeFetch } from "../http.js";

const API_HOSTS = ["api.subdl.com"];
const DOWNLOAD_HOSTS = ["subdl.com"];
// SubDL Pro: 30,000 requests and 2,000 key-authenticated downloads a day.
const limiter = limiterFor("subdl", { minIntervalMs: 100, concurrency: 4 });

function allowedDownloadUrl(value) {
  try {
    const url = new URL(value, "https://dl.subdl.com");
    return url.protocol === "https:" && (url.hostname === "subdl.com" || url.hostname.endsWith(".subdl.com"));
  } catch {
    return false;
  }
}

// SubDL now appends "?api_key=<key>" to the file URLs it returns. Those URLs
// end up in the cache and inside the subtitle links sent to players, so the
// key is removed; downloads send it in the X-API-Key header instead.
export function withoutApiKey(value) {
  if (!value) return value;
  const text = String(value);
  if (!/api_key=/i.test(text)) return text;
  try {
    const absolute = /^https?:/i.test(text);
    const url = new URL(text, "https://dl.subdl.com");
    url.searchParams.delete("api_key");
    return absolute ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return text.replace(/[?&]api_key=[^&#]*/gi, "");
  }
}

function positiveNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function mapSubtitle(parent, file, catalogMatch, episodeScoped = false) {
  const downloadRef = withoutApiKey(file.url || parent.url);
  if (!downloadRef || !allowedDownloadUrl(downloadRef)) return null;
  const language = String(file.language || parent.language || "AR").toUpperCase();
  if (!["AR", "ARA", "ARABIC"].includes(language)) return null;
  const release = file.release_name || parent.release_name || parent.name || file.name || "";
  return {
    provider: "subdl",
    fileId: file.file_n_id || parent.n_id || downloadRef,
    downloadRef,
    fileName: file.name || parent.name || `${release}.srt`,
    fileSize: positiveNumber(file.size || parent.size),
    release,
    comment: String(parent.comment || "").slice(0, 300),
    uploader: String(parent.author || "").slice(0, 80),
    language: "ar",
    hashMatch: false,
    catalogMatch,
    episodeScoped,
    fps: positiveNumber(file.fps || parent.fps),
    rating: Number(parent.rating) || 0,
    downloadCount: Number(parent.downloads) || 0,
    fromTrusted: false,
    // prefer_followed=1: uploaders the key owner follows / muted on SubDL.
    followed: parent.followed === true,
    muted: parent.muted === true,
    hearingImpaired: Boolean(file.hi ?? parent.hi),
    aiTranslated: Boolean(file.ai_translated ?? parent.ai_translated),
    machineTranslated: Number(file.production_type ?? parent.production_type) === 3,
    featureDetails: {
      year: positiveNumber(file.year || parent.year),
      seasonNumber: positiveNumber(file.season ?? parent.season),
      episodeNumber: positiveNumber(file.episode ?? parent.episode)
    }
  };
}

export class SubDLProvider {
  constructor(config) {
    this.id = "subdl";
    this.config = config;
  }

  async search(context, _maxPages, { signal } = {}) {
    const common = {
      api_key: this.config.apiKey,
      type: context.media.type === "series" ? "tv" : "movie",
      languages: "AR",
      subs_per_page: "30",
      releases: "1",
      // Do not send hi=1: SubDL treats it as a filter and returns only
      // hearing-impaired files (1 result instead of 30 for a popular film).
      unpack: "1",
      client: "stremio",
      // The key belongs to the add-on's owner: translators followed on
      // SubDL come first, muted ones go last.
      prefer_followed: "1"
    };
    const searches = [];
    if (context.media.imdbId) searches.push(new URLSearchParams({ ...common, imdb_id: `tt${context.media.imdbId}` }));
    if (context.extra.filename) {
      searches.push(new URLSearchParams({ ...common, file_name: context.extra.filename }));
      if (/\[[^\]]+\]/.test(context.extra.filename)) {
        const cleaned = String(context.extra.filename)
          .replace(/\[[^\]]*\]/g, " ")
          .replace(/\.[a-z0-9]{2,4}$/i, "")
          .replace(/\s+/g, " ")
          .trim();
        if (cleaned && cleaned !== context.extra.filename) {
          searches.push(new URLSearchParams({ ...common, file_name: cleaned }));
        }
      }
    }
    if (!searches.length) return [];
    if (context.media.type === "series") {
      for (const params of searches) {
        params.set("season_number", String(context.media.season));
        params.set("episode_number", String(context.media.episode));
      }
      if (context.media.imdbId && Number.isInteger(context.media.absoluteEpisode) && context.media.absoluteEpisode !== context.media.episode) {
        searches.push(new URLSearchParams({
          ...common,
          imdb_id: `tt${context.media.imdbId}`,
          season_number: "1",
          episode_number: String(context.media.absoluteEpisode)
        }));
      }
    }
    const settled = await Promise.allSettled(searches.map(async (params) => {
      let response;
      try {
        response = await safeFetch(`${this.config.baseUrl}/subtitles?${params}`, {
          allowedHosts: API_HOSTS,
          headers: { Accept: "application/json" },
          signal,
          timeoutMs: 7000,
          limiter,
          label: "SubDL search",
          maxBytes: 4 * 1024 * 1024
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 429) throw new HttpError("SubDL request quota has been reached", { status: 429 });
        if (error instanceof HttpError && error.status) throw new HttpError(`SubDL search failed with HTTP ${error.status}`, { status: error.status });
        throw error;
      }
      const payload = response.json();
      if (payload?.status === false) throw new Error(`SubDL search failed: ${payload.error || "unknown error"}`);
      return payload;
    }));
    const payloads = settled.filter((item) => item.status === "fulfilled").map((item) => item.value);
    if (!payloads.length) throw settled[0].reason;
    const candidates = [];
    for (const payload of payloads) {
      for (const subtitle of payload.subtitles || []) {
        const files = subtitle.unpack_files?.length ? subtitle.unpack_files : [subtitle];
        for (const file of files) {
          const candidate = mapSubtitle(subtitle, file, Boolean(context.media.imdbId), context.media.type === "series");
          if (candidate) candidates.push(candidate);
        }
      }
    }
    return [...new Map(candidates.map((candidate) => [String(candidate.downloadRef), candidate])).values()];
  }

  // Plan and today's usage (for /health). No key or personal data is returned.
  async account() {
    if (this.accountCache && Date.now() - this.accountCache.at < 10 * 60 * 1000) return this.accountCache.value;
    const response = await safeFetch(`${this.config.baseUrl}/me?api_key=${encodeURIComponent(this.config.apiKey)}`, {
      allowedHosts: API_HOSTS, headers: { Accept: "application/json" }, timeoutMs: 5000, limiter, label: "SubDL account", maxBytes: 256 * 1024
    });
    const payload = response.json();
    const value = {
      plan: payload?.pro?.plan?.name || (payload?.pro?.isPaid ? "paid" : "free"),
      requestsToday: payload?.apiAccount?.requests?.today,
      requestLimit: payload?.apiAccount?.requests?.limit,
      downloadsToday: payload?.apiAccount?.downloads?.today,
      downloadLimit: payload?.apiAccount?.downloads?.limit
    };
    this.accountCache = { at: Date.now(), value };
    return value;
  }

  async download(ref, { signal } = {}) {
    const url = new URL(withoutApiKey(ref), "https://dl.subdl.com").toString();
    const response = await safeFetch(url, {
      allowedHosts: DOWNLOAD_HOSTS,
      headers: { "X-API-Key": this.config.apiKey },
      signal,
      timeoutMs: 12000,
      limiter,
      label: "SubDL download",
      maxBytes: 20 * 1024 * 1024
    });
    return { buffer: response.buffer, fileName: "subtitle.zip" };
  }

  async findTimingReferences(context, { signal, limit = 2 } = {}) {
    if (!this.config?.apiKey || (!context.media.imdbId && !context.extra.filename)) return [];
    const params = new URLSearchParams({
      api_key: this.config.apiKey,
      type: context.media.type === "series" ? "tv" : "movie",
      languages: "EN",
      subs_per_page: "15",
      releases: "1",
      unpack: "1",
      client: "stremio"
    });
    if (context.media.imdbId) params.set("imdb_id", `tt${context.media.imdbId}`);
    else if (context.extra.filename) params.set("file_name", context.extra.filename);
    if (context.media.type === "series") {
      params.set("season_number", String(context.media.season));
      params.set("episode_number", String(context.media.episode));
    }
    const response = await safeFetch(`${this.config.baseUrl}/subtitles?${params}`, {
      allowedHosts: API_HOSTS,
      headers: { Accept: "application/json" },
      signal,
      timeoutMs: 6000,
      limiter,
      label: "SubDL timing reference",
      maxBytes: 2 * 1024 * 1024
    }).catch(() => null);
    if (!response) return [];
    const payload = response.json();
    const out = [];
    for (const subtitle of payload?.subtitles || []) {
      const files = subtitle.unpack_files?.length ? subtitle.unpack_files : [subtitle];
      for (const file of files) {
        const ref = withoutApiKey(file.url || subtitle.url);
        if (!ref || !allowedDownloadUrl(ref)) continue;
        out.push({
          provider: "subdl",
          fileId: file.file_n_id || subtitle.n_id || ref,
          downloadRef: ref,
          fileName: file.name || subtitle.name || "reference.srt",
          release: file.release_name || subtitle.release_name || "",
          language: "en",
          timingReferenceKind: "release"
        });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }
}
