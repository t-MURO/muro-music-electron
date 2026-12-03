import fs from "node:fs/promises";
import path from "node:path";
import { parseFile } from "music-metadata";
import { resolveStoredTrackPath } from "./libraryPaths.mjs";

const LRCLIB_ROOT = "https://lrclib.net/api";
const USER_AGENT = "MuroMusic/0.2.1 (https://github.com/t-MURO/muro-music-electron)";
const NOT_FOUND_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_SIDECAR_BYTES = 512 * 1024;
// ID3v2 SYLT timestamp format 2 is milliseconds; format 1 (MPEG frames)
// cannot be converted without the frame rate and is ignored.
const TIMESTAMP_FORMAT_MILLISECONDS = 2;

const cleanText = (value) => String(value ?? "").trim();

/**
 * Lyrics stay valid while the fields LRCLIB matches on are unchanged, so an
 * edited title or artist triggers a fresh lookup.
 */
const lyricsIdentity = (track) =>
  [
    cleanText(track.title),
    cleanText(track.artist),
    cleanText(track.album),
    Math.round(Number(track.duration_seconds) || 0),
  ].join("\u0000");

const formatLrcTimestamp = (milliseconds) => {
  const totalCentiseconds = Math.max(0, Math.round(milliseconds / 10));
  const minutes = Math.floor(totalCentiseconds / 6_000);
  const seconds = Math.floor((totalCentiseconds % 6_000) / 100);
  const centiseconds = totalCentiseconds % 100;
  return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centiseconds).padStart(2, "0")}]`;
};

const LRC_LINE = /^\s*\[\d+:\d+(?:\.\d+)?\]/m;

const readSidecarLyrics = async (sourcePath) => {
  if (!path.isAbsolute(sourcePath)) return null;
  const { dir, name, ext } = path.parse(sourcePath);
  if (ext.toLowerCase() === ".lrc") return null;
  const sidecar = path.join(dir, `${name}.lrc`);
  const info = await fs.lstat(sidecar);
  // Only read an ordinary file next to the registered track.
  if (!info.isFile() || info.size === 0 || info.size > MAX_SIDECAR_BYTES) return null;
  const file = await fs.open(sidecar, "r");
  try {
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > info.size) return null;
    const encoding =
      bytes[0] === 255 && bytes[1] === 254
        ? "utf-16le"
        : bytes[0] === 254 && bytes[1] === 255
          ? "utf-16be"
          : "utf-8";
    const synced = new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(0, bytesRead)).trim();
    return LRC_LINE.test(synced) ? { source: "sidecar", synced, plain: null, instrumental: false } : null;
  } finally {
    await file.close();
  }
};

/** Converts music-metadata's lyrics tags into the LRCLIB result shape. */
export const lyricsFromTags = (tags = []) => {
  let synced = null;
  let plain = null;
  for (const tag of tags) {
    const syncText = Array.isArray(tag?.syncText) ? tag.syncText : [];
    if (
      !synced &&
      syncText.length > 0 &&
      tag.timeStampFormat === TIMESTAMP_FORMAT_MILLISECONDS &&
      syncText.every((line) => Number.isFinite(line.timestamp))
    ) {
      synced = syncText
        .map((line) => `${formatLrcTimestamp(line.timestamp)} ${cleanText(line.text)}`)
        .join("\n");
    }
    const text = cleanText(tag?.text);
    if (!text) continue;
    // Many taggers store LRC-formatted text in the plain lyrics field.
    if (!synced && LRC_LINE.test(text)) synced = text;
    else if (!plain) plain = text;
  }
  if (!synced && !plain) return null;
  return { synced, plain, instrumental: false };
};

const readEmbeddedLyricsFromFile = async (sourcePath) => {
  const metadata = await parseFile(sourcePath, { duration: false, skipCovers: true });
  return lyricsFromTags(metadata.common.lyrics);
};

const fromLrclibEntry = (entry) => {
  const synced = cleanText(entry?.syncedLyrics) || null;
  const plain = cleanText(entry?.plainLyrics) || null;
  const instrumental = Boolean(entry?.instrumental);
  if (!synced && !plain && !instrumental) return null;
  return { synced, plain, instrumental };
};

export const createLyricsService = ({
  fetchImpl = globalThis.fetch,
  readEmbeddedLyrics = readEmbeddedLyricsFromFile,
  now = () => Date.now(),
} = {}) => {
  const requestJson = async (url) => {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { Accept: "application/json", "User-Agent": USER_AGENT },
        signal:
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            : undefined,
      });
    } catch (error) {
      throw new Error(
        `LRCLIB is temporarily unreachable. ${error instanceof Error ? error.message : error}`,
      );
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`LRCLIB request failed (${response.status})`);
    return response.json();
  };

  const lookupOnline = async (track) => {
    const title = cleanText(track.title);
    const artist = cleanText(track.artist);
    if (!title || !artist) return null;
    const params = new URLSearchParams({ track_name: title, artist_name: artist });
    if (cleanText(track.album)) params.set("album_name", cleanText(track.album));
    const duration = Math.round(Number(track.duration_seconds) || 0);
    if (duration > 0) params.set("duration", String(duration));
    const exact = fromLrclibEntry(await requestJson(`${LRCLIB_ROOT}/get?${params}`));
    if (exact) return exact;

    // The exact lookup requires a matching album and duration. The search is
    // looser but answers 503 "ServerOverloaded" for many queries without a
    // match; after a definitive 404 that is treated as "not found".
    const search = new URLSearchParams({ track_name: title, artist_name: artist });
    let results;
    try {
      results = await requestJson(`${LRCLIB_ROOT}/search?${search}`);
    } catch {
      return null;
    }
    const candidates = Array.isArray(results) ? results : [];
    return fromLrclibEntry(
      candidates.find((entry) => cleanText(entry?.syncedLyrics)) ??
        candidates.find((entry) => cleanText(entry?.plainLyrics)) ??
        candidates.find((entry) => entry?.instrumental),
    );
  };

  const store = (db, trackId, identity, source, lyrics) => {
    db.prepare(
      `
      INSERT INTO lyrics_cache(
        track_id, identity, source, synced, plain, instrumental, fetched_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET
        identity = excluded.identity,
        source = excluded.source,
        synced = excluded.synced,
        plain = excluded.plain,
        instrumental = excluded.instrumental,
        fetched_at = excluded.fetched_at
    `,
    ).run(
      trackId,
      identity,
      source,
      lyrics?.synced ?? null,
      lyrics?.plain ?? null,
      lyrics?.instrumental ? 1 : 0,
      now(),
    );
  };

  return {
    /**
     * Returns `{ source, synced, plain, instrumental }`, or `null` when the
     * track has no known lyrics. Throws only when LRCLIB cannot be reached.
     */
    async loadTrackLyrics(db, { trackId, allowOnline = true } = {}) {
      const track = db
        .prepare(
          `
        SELECT id, title, artist, album, duration_seconds, source_path
        FROM tracks WHERE id = ?
      `,
        )
        .get(cleanText(trackId));
      if (!track) throw new Error("Track was not found in the library");
      const libraryRoot = db
        .prepare("SELECT value FROM app_metadata WHERE key = 'library_root'")
        .get()?.value;
      const sourcePath = resolveStoredTrackPath(track.source_path, libraryRoot);
      // Local edits take effect when the lyrics are opened again, even if a
      // previous embedded or online result is cached.
      const sidecar = await readSidecarLyrics(sourcePath).catch(() => null);
      if (sidecar) return sidecar;
      const identity = lyricsIdentity(track);
      const cached = db
        .prepare(
          `
        SELECT identity, source, synced, plain, instrumental, fetched_at
        FROM lyrics_cache WHERE track_id = ?
      `,
        )
        .get(track.id);
      if (cached && cached.identity === identity) {
        if (cached.source !== "none") {
          return {
            source: cached.source,
            synced: cached.synced,
            plain: cached.plain,
            instrumental: Boolean(cached.instrumental),
          };
        }
        if (Number(cached.fetched_at) >= now() - NOT_FOUND_CACHE_TTL_MS) return null;
      }

      const embedded = await readEmbeddedLyrics(sourcePath).catch(() => null);
      if (embedded) {
        store(db, track.id, identity, "embedded", embedded);
        return { source: "embedded", ...embedded };
      }

      // Without online lookups nothing is cached, so enabling them later
      // still searches this track.
      if (!allowOnline) return null;
      const online = await lookupOnline(track);
      store(db, track.id, identity, online ? "lrclib" : "none", online);
      return online ? { source: "lrclib", ...online } : null;
    },
  };
};
