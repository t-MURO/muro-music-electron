import fs from "node:fs";
import path from "node:path";
import {
  closeDatabase,
  closeDatabases,
  configureLibraryRoot,
  getLibraryRoot,
  loadArtistCredits,
  loadPlaylists,
  loadRecentlyPlayed,
  loadTracks,
  mergeArtistEntities,
  migrateStructuredArtistCredits,
  openDatabase,
  rebuildSearchIndex,
  refreshSearchText,
  replaceTrackArtistCredits,
  resolveLibraryPath,
  resolveTrackPath,
  searchTrackIds,
  storeTrackPath,
  technicalTrackFields,
} from "./database.mjs";
import { createLibraryBackup, restoreLibraryBackup } from "./dataArchive.mjs";
import { validateTrackCues } from "./trackCues.mjs";
import { createLyricsService } from "./lyrics.mjs";
import { createAutomaticBackups, SAFETY_BACKUP_FAILED } from "./automaticBackups.mjs";
import {
  createPlaylistSnapshot,
  deletePlaylistSnapshot,
  listPlaylistHistory,
  listPlaylistSnapshots,
  redoPlaylistHistory,
  restorePlaylistSnapshot,
  undoPlaylistHistory,
  withPlaylistHistory,
} from "./history.mjs";
import {
  AUDIO_EXTENSIONS,
  cacheCoverBytes,
  cacheCoverFile,
  collectAudioPaths,
  extractCoverMetadata,
  extractTechnicalMetadata,
  importAudioFile,
  readAudioDuration,
  writeMetadataToFile,
} from "./metadata.mjs";
import { createWaveformCache } from "./waveformCache.mjs";
import { createArtistProfileService } from "./artistProfiles.mjs";
import { createAlbumCoverService } from "./albumCovers.mjs";
import { createCastService } from "./cast/castService.mjs";
import { createDlnaService } from "./dlna/dlnaService.mjs";
import { createAcoustIdService } from "./acoustid.mjs";
import { createCredentialStore } from "./scrobbling/credentials.mjs";
import { createScrobbleService } from "./scrobbling/scrobbleService.mjs";
import {
  exportAllPlaylists,
  exportItunesLibrary,
  exportOrganizedLibrary,
} from "./libraryExport.mjs";
import { createLibraryWatcher } from "./libraryWatcher.mjs";
import {
  acceptInboxTracks,
  repairLibraryStructure,
  validateLibraryStructure,
} from "./inboxOrganizer.mjs";
import { listPlaylistFilesForImport, readPlaylistForImport } from "./playlistFiles.mjs";
import { createPlaylistSyncService } from "./playlistSync.mjs";
import { createPathAccess, createPathAccessError, normalizeAccessPath } from "./pathAccess.mjs";
import { portablePathKey } from "./libraryPaths.mjs";

const allowedUpdates = {
  title: "title",
  artist: "artist",
  artists: "album_artist",
  albumArtist: "album_artist",
  album: "album",
  trackNumber: "track_number",
  trackTotal: "track_total",
  discNumber: "disc_number",
  discTotal: "disc_total",
  year: "year",
  genre: "genre_json",
  comment: "comment_json",
  label: "label",
  bpm: "bpm",
  key: "key",
  rating: "rating",
  coverArtPath: "cover_art_path",
  coverArtThumbPath: "cover_art_thumb_path",
  musicBrainzTrackId: "musicbrainz_trackid",
  musicBrainzAlbumId: "musicbrainz_albumid",
  musicBrainzReleaseGroupId: "musicbrainz_releasegroupid",
  acoustIdId: "acoustid_id",
};

const MUSICBRAINZ_RECORDING_SEARCH = "https://musicbrainz.org/ws/2/recording/";
const MUSICBRAINZ_RELEASE_SEARCH = "https://musicbrainz.org/ws/2/release/";
const MUSICBRAINZ_USER_AGENT =
  "MuroMusicElectron/0.1.2 (https://github.com/t-MURO/muro-music-electron)";
const MUSICBRAINZ_RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const createMusicBrainzFetcher = ({
  fetchImpl = globalThis.fetch,
  intervalMs = 1_100,
  requestTimeoutMs = 15_000,
  retryCount = 2,
} = {}) => {
  let requestQueue = Promise.resolve();
  let nextRequestAt = 0;

  const requestOnce = async (url) => {
    const waitMs = Math.max(0, nextRequestAt - Date.now());
    if (waitMs > 0) await sleep(waitMs);
    nextRequestAt = Date.now() + intervalMs;
    return fetchImpl(url, {
      headers: { Accept: "application/json", "User-Agent": MUSICBRAINZ_USER_AGENT },
      signal:
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(requestTimeoutMs)
          : undefined,
    });
  };

  return (url) => {
    const request = requestQueue.then(async () => {
      let lastError;
      for (let attempt = 0; attempt <= retryCount; attempt += 1) {
        try {
          const response = await requestOnce(url);
          if (!MUSICBRAINZ_RETRYABLE_STATUSES.has(response.status) || attempt === retryCount) {
            return response;
          }
          await response.body?.cancel().catch(() => undefined);
        } catch (error) {
          lastError = error;
          if (attempt === retryCount) break;
        }
      }
      const cause = lastError?.cause ?? lastError;
      const code = typeof cause?.code === "string" ? ` (${cause.code})` : "";
      throw new Error(
        `MusicBrainz is temporarily unreachable${code}. Check your connection and try again.`,
        { cause: lastError },
      );
    });
    requestQueue = request.then(
      () => undefined,
      () => undefined,
    );
    return request;
  };
};

const quotedMusicBrainzTerm = (value) =>
  `"${String(value ?? "")
    .trim()
    .replace(/([\\"])/g, "\\$1")}"`;

const artistCreditParts = (credit) =>
  (Array.isArray(credit) ? credit : []).flatMap((entry) => {
    const creditedName = String(entry?.name ?? entry?.artist?.name ?? "").trim();
    if (!creditedName) return [];
    const canonicalName = String(entry?.artist?.name ?? creditedName).trim() || creditedName;
    const musicBrainzId = String(entry?.artist?.id ?? "").trim();
    return [
      {
        name: canonicalName,
        creditedName,
        joinPhrase: String(entry?.joinphrase ?? ""),
        musicBrainzId: /^[0-9a-f-]{36}$/i.test(musicBrainzId) ? musicBrainzId : null,
      },
    ];
  });

const fallbackArtistCredit = (displayText) => {
  const name = String(displayText ?? "").trim();
  return name ? [{ name, creditedName: name, joinPhrase: "", musicBrainzId: null }] : [];
};

const artistCreditName = (credit) =>
  artistCreditParts(credit)
    .map((entry) => `${entry.creditedName}${entry.joinPhrase}`)
    .join("")
    .trim();

const searchTrackMetadata = async ({ title, artist, album }, fetchMusicBrainz) => {
  const cleanTitle = String(title ?? "").trim();
  const cleanArtist = String(artist ?? "").trim();
  if (!cleanTitle || !cleanArtist)
    throw new Error("Title and artist are required to search for metadata");

  const url = new URL(MUSICBRAINZ_RECORDING_SEARCH);
  url.searchParams.set(
    "query",
    `recording:${quotedMusicBrainzTerm(cleanTitle)} AND artist:${quotedMusicBrainzTerm(cleanArtist)}`,
  );
  url.searchParams.set("fmt", "json");
  url.searchParams.set("limit", "10");
  const response = await fetchMusicBrainz(url);
  if (!response.ok) throw new Error(`MusicBrainz metadata search failed (${response.status})`);
  const payload = await response.json();
  const candidates = [];
  for (const recording of Array.isArray(payload?.recordings) ? payload.recordings : []) {
    const releases =
      Array.isArray(recording?.releases) && recording.releases.length > 0
        ? recording.releases
        : [null];
    for (const release of releases) {
      const releaseTitle = String(release?.title ?? "").trim();
      const recordingArtistCredits = artistCreditParts(recording?.["artist-credit"]);
      const recordingArtist = artistCreditName(recording?.["artist-credit"]) || cleanArtist;
      const releaseArtistCredits = artistCreditParts(release?.["artist-credit"]);
      const releaseArtist = artistCreditName(release?.["artist-credit"]) || recordingArtist;
      const tags = Array.isArray(recording?.tags) ? [...recording.tags] : [];
      tags.sort((left, right) => Number(right?.count ?? 0) - Number(left?.count ?? 0));
      candidates.push({
        id: `${recording.id}:${release?.id ?? "recording"}`,
        score: Number(recording?.score ?? 0),
        recordingId: recording?.id ?? null,
        releaseId: release?.id ?? null,
        releaseGroupId: release?.["release-group"]?.id ?? null,
        title: String(recording?.title ?? cleanTitle),
        artist: recordingArtist,
        artistCredits:
          recordingArtistCredits.length > 0
            ? recordingArtistCredits
            : fallbackArtistCredit(recordingArtist),
        album: releaseTitle,
        albumArtist: releaseArtist,
        albumArtistCredits:
          releaseArtistCredits.length > 0
            ? releaseArtistCredits
            : recordingArtistCredits.length > 0
              ? recordingArtistCredits
              : fallbackArtistCredit(releaseArtist),
        year: /^\d{4}/.test(String(release?.date ?? ""))
          ? Number(String(release.date).slice(0, 4))
          : null,
        country: release?.country ?? null,
        status: release?.status ?? null,
        genre: tags[0]?.name ?? null,
        albumMatch: Boolean(
          album &&
          releaseTitle.localeCompare(String(album), undefined, { sensitivity: "base" }) === 0,
        ),
      });
    }
  }
  candidates.sort(
    (left, right) =>
      Number(right.albumMatch) - Number(left.albumMatch) ||
      right.score - left.score ||
      (left.year ?? 9999) - (right.year ?? 9999),
  );
  return candidates.slice(0, 30);
};

const releaseYear = (release) =>
  /^\d{4}/.test(String(release?.date ?? "")) ? Number(String(release.date).slice(0, 4)) : null;

const releaseLabel = (release) => {
  const labels = Array.isArray(release?.["label-info"]) ? release["label-info"] : [];
  return (
    labels
      .map((entry) => entry?.label?.name)
      .filter(Boolean)
      .join(", ") || null
  );
};

const releaseTrackCount = (release) => {
  const media = Array.isArray(release?.media) ? release.media : [];
  return media.reduce(
    (total, medium) => total + Number(medium?.["track-count"] ?? medium?.tracks?.length ?? 0),
    0,
  );
};

const searchAlbumMetadata = async ({ album, artist }, fetchMusicBrainz) => {
  const cleanAlbum = String(album ?? "").trim();
  const cleanArtist = String(artist ?? "").trim();
  if (!cleanAlbum || !cleanArtist)
    throw new Error("Album and album artist are required to search for metadata");
  const url = new URL(MUSICBRAINZ_RELEASE_SEARCH);
  url.searchParams.set(
    "query",
    `release:${quotedMusicBrainzTerm(cleanAlbum)} AND artist:${quotedMusicBrainzTerm(cleanArtist)}`,
  );
  url.searchParams.set("fmt", "json");
  url.searchParams.set("limit", "15");
  const response = await fetchMusicBrainz(url);
  if (!response.ok) throw new Error(`MusicBrainz album search failed (${response.status})`);
  const payload = await response.json();
  return (Array.isArray(payload?.releases) ? payload.releases : [])
    .map((release) => {
      const credits = artistCreditParts(release?.["artist-credit"]);
      const artist = artistCreditName(release?.["artist-credit"]) || cleanArtist;
      return {
        id: release.id,
        score: Number(release?.score ?? 0),
        title: String(release?.title ?? cleanAlbum),
        artist,
        artistCredits: credits.length > 0 ? credits : fallbackArtistCredit(artist),
        releaseGroupId: release?.["release-group"]?.id ?? null,
        year: releaseYear(release),
        country: release?.country ?? null,
        status: release?.status ?? null,
        barcode: release?.barcode ?? null,
        trackCount: releaseTrackCount(release),
        disambiguation: release?.disambiguation ?? null,
      };
    })
    .sort((left, right) => right.score - left.score || (left.year ?? 9999) - (right.year ?? 9999));
};

const loadAlbumMetadata = async ({ releaseId }, fetchMusicBrainz) => {
  const id = String(releaseId ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid MusicBrainz release ID");
  const url = new URL(`${MUSICBRAINZ_RELEASE_SEARCH}${id}`);
  url.searchParams.set("inc", "recordings+artist-credits+release-groups+labels+genres");
  url.searchParams.set("fmt", "json");
  const response = await fetchMusicBrainz(url);
  if (!response.ok) throw new Error(`MusicBrainz album lookup failed (${response.status})`);
  const release = await response.json();
  const media = Array.isArray(release?.media) ? release.media : [];
  const genres = Array.isArray(release?.genres) ? [...release.genres] : [];
  const releaseArtistCredits = artistCreditParts(release?.["artist-credit"]);
  const releaseArtist = artistCreditName(release?.["artist-credit"]);
  genres.sort((left, right) => Number(right?.count ?? 0) - Number(left?.count ?? 0));
  return {
    id: release.id,
    title: String(release?.title ?? ""),
    artist: releaseArtist,
    artistCredits:
      releaseArtistCredits.length > 0 ? releaseArtistCredits : fallbackArtistCredit(releaseArtist),
    releaseGroupId: release?.["release-group"]?.id ?? null,
    year: releaseYear(release),
    country: release?.country ?? null,
    status: release?.status ?? null,
    label: releaseLabel(release),
    genre: genres[0]?.name ?? null,
    discTotal: media.length || null,
    tracks: media.flatMap((medium, mediumIndex) => {
      const tracks = Array.isArray(medium?.tracks) ? medium.tracks : [];
      return tracks.map((track, trackIndex) => {
        const creditSource = Array.isArray(track?.["artist-credit"])
          ? track["artist-credit"]
          : Array.isArray(track?.recording?.["artist-credit"])
            ? track.recording["artist-credit"]
            : release?.["artist-credit"];
        const artistCredits = artistCreditParts(creditSource);
        const artist = artistCreditName(creditSource) || releaseArtist;
        return {
          id: track.id ?? `${mediumIndex + 1}:${trackIndex + 1}`,
          recordingId: track?.recording?.id ?? null,
          title: String(track?.title ?? track?.recording?.title ?? ""),
          artist,
          artistCredits: artistCredits.length > 0 ? artistCredits : fallbackArtistCredit(artist),
          trackNumber: Number(track?.position ?? trackIndex + 1),
          trackTotal: Number(medium?.["track-count"] ?? tracks.length),
          discNumber: Number(medium?.position ?? mediumIndex + 1),
          discTotal: media.length,
        };
      });
    }),
  };
};

const listJson = (value) =>
  JSON.stringify(
    String(value ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

const exportPlaylistFile = async (dbPath, playlistId, filePath) => {
  const rows = openDatabase(dbPath)
    .prepare(
      `
    SELECT t.source_path, t.duration_seconds, t.artist, t.title
    FROM playlist_tracks pt
    JOIN tracks t ON t.id = pt.track_id
    WHERE pt.playlist_id = ?
    ORDER BY pt.position ASC
  `,
    )
    .all(playlistId);
  const lines = ["#EXTM3U"];
  for (const row of rows) {
    const duration = Math.max(-1, Math.round(Number(row.duration_seconds) || -1));
    lines.push(
      `#EXTINF:${duration},${row.artist || "Unknown Artist"} - ${row.title || "Unknown Title"}`,
    );
    lines.push(resolveTrackPath(dbPath, row.source_path));
  }
  await fs.promises.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await fs.promises.writeFile(filePath, `${lines.join("\r\n")}\r\n`, "utf8");
  return { exported: rows.length, filePath };
};

const bulkTrackOperation = (dbPath, trackIds, sqlPrefix) => {
  if (!trackIds.length) return;
  const db = openDatabase(dbPath);
  const placeholders = trackIds.map(() => "?").join(", ");
  db.prepare(`${sqlPrefix} (${placeholders})`).run(...trackIds);
};

const metadataValueFromDatabase = (key, value) => {
  if (key !== "genre" && key !== "comment") return value;
  try {
    const parsed = JSON.parse(value ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

const normalizedArtistCredits = (value) =>
  (Array.isArray(value) ? value : []).map((credit) => {
    const creditedName = String(
      credit?.creditedName ?? credit?.credited_name ?? credit?.name ?? "",
    );
    const name = String(credit?.name ?? creditedName).trim() || creditedName.trim();
    return {
      ...(credit?.artistId || credit?.artist_id
        ? { artistId: String(credit.artistId ?? credit.artist_id) }
        : {}),
      name,
      creditedName,
      joinPhrase: String(credit?.joinPhrase ?? credit?.join_phrase ?? ""),
      ...(credit?.musicBrainzId || credit?.musicbrainz_id
        ? { musicBrainzId: String(credit.musicBrainzId ?? credit.musicbrainz_id) }
        : {}),
      ...(credit?.role ? { role: String(credit.role) } : {}),
    };
  });

const displayArtistCredits = (credits) =>
  normalizedArtistCredits(credits)
    .map((credit) => `${credit.creditedName}${credit.joinPhrase}`)
    .join("");

const legacyCreditForDisplay = (displayText) => {
  const creditedName = String(displayText ?? "");
  const name = creditedName.trim();
  return name ? [{ name, creditedName, joinPhrase: "" }] : [];
};

const canonicalMetadataUpdates = (updates) => {
  const normalized = { ...(updates ?? {}) };
  if (hasOwn(normalized, "albumArtist")) {
    normalized.artists = normalized.albumArtist;
    delete normalized.albumArtist;
  }
  if (hasOwn(normalized, "artistCredits") && !hasOwn(normalized, "artist")) {
    normalized.artist = displayArtistCredits(normalized.artistCredits);
  }
  if (hasOwn(normalized, "albumArtistCredits") && !hasOwn(normalized, "artists")) {
    normalized.artists = displayArtistCredits(normalized.albumArtistCredits);
  }
  return normalized;
};

const artistCreditPlan = (updates, scope) => {
  const displayKey = scope === "track" ? "artist" : "artists";
  const creditsKey = scope === "track" ? "artistCredits" : "albumArtistCredits";
  if (!hasOwn(updates, displayKey) && !hasOwn(updates, creditsKey)) return null;
  const displayText = String(updates[displayKey] ?? "");
  const credits = hasOwn(updates, creditsKey)
    ? normalizedArtistCredits(updates[creditsKey])
    : legacyCreditForDisplay(displayText);
  return { scope, displayKey, creditsKey, displayText, credits };
};

const comparableArtistCredits = (credits) =>
  normalizedArtistCredits(credits).map((credit) => ({
    name: credit.name,
    creditedName: credit.creditedName,
    joinPhrase: credit.joinPhrase,
    musicBrainzId: credit.musicBrainzId ?? null,
    role: credit.role ?? null,
  }));

// TagLib reports file-system failures as opaque WASM error codes. Probe the
// file directly so the renderer can explain the usual causes.
const tagWriteFailureReason = async (sourcePath) => {
  let handle;
  try {
    handle = await fs.promises.open(sourcePath, "r+");
    return "unknown";
  } catch (error) {
    switch (error?.code) {
      case "ENOENT":
        return "missing";
      case "EACCES":
      case "EPERM":
      case "EROFS":
        return "readOnly";
      case "EBUSY":
        return "locked";
      default:
        return "unknown";
    }
  } finally {
    await handle?.close();
  }
};

const updateTrackMetadata = async (dbPath, trackIds, updates, source = "user") => {
  const normalizedUpdates = canonicalMetadataUpdates(updates);
  if (!trackIds.length || Object.keys(normalizedUpdates).length === 0) {
    return { updated: 0, filesWritten: 0, fileWriteErrors: [] };
  }
  const db = openDatabase(dbPath);
  const entries = Object.entries(normalizedUpdates)
    .filter(([key]) => allowedUpdates[key])
    .map(([key, value]) => [
      allowedUpdates[key],
      key === "genre" || key === "comment" ? listJson(value) : value,
    ]);
  if (!entries.length) return { updated: 0, filesWritten: 0, fileWriteErrors: [] };
  const creditPlans = [
    artistCreditPlan(normalizedUpdates, "track"),
    artistCreditPlan(normalizedUpdates, "album"),
  ].filter(Boolean);

  const updateDatabase = db.transaction(() => {
    const historyInsert = db.prepare(`
      INSERT INTO metadata_change_history(track_id, changed_at, source, changes_json)
      VALUES (?, ?, ?, ?)
    `);
    const selectCurrent = db.prepare(
      `SELECT ${entries.map(([column]) => column).join(", ")} FROM tracks WHERE id = ?`,
    );
    const priorCredits = loadArtistCredits(db, trackIds);
    const changedAt = new Date().toISOString();
    for (const id of trackIds) {
      const current = selectCurrent.get(id);
      if (!current) continue;
      const changes = {};
      for (const [key, requestedValue] of Object.entries(normalizedUpdates)) {
        const column = allowedUpdates[key];
        if (!column) continue;
        const before = metadataValueFromDatabase(key, current[column]);
        const after = metadataValueFromDatabase(
          key,
          key === "genre" || key === "comment" ? listJson(requestedValue) : requestedValue,
        );
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          changes[key] = { before, after };
        }
      }
      const prior = priorCredits.get(String(id)) ?? {
        artist_credits: [],
        album_artist_credits: [],
      };
      for (const plan of creditPlans) {
        const column = allowedUpdates[plan.displayKey];
        const beforeDisplay = String(current[column] ?? "");
        const beforeCredits =
          plan.scope === "track" ? prior.artist_credits : prior.album_artist_credits;
        const normalizedBeforeCredits =
          beforeCredits.length > 0
            ? comparableArtistCredits(beforeCredits)
            : comparableArtistCredits(legacyCreditForDisplay(beforeDisplay));
        const normalizedAfterCredits = comparableArtistCredits(plan.credits);
        if (JSON.stringify(normalizedBeforeCredits) === JSON.stringify(normalizedAfterCredits)) {
          continue;
        }
        const change = changes[plan.displayKey] ?? {
          before: beforeDisplay,
          after: plan.displayText,
        };
        change.beforeCredits = normalizedBeforeCredits;
        change.afterCredits = normalizedAfterCredits;
        changes[plan.displayKey] = change;
      }
      if (Object.keys(changes).length) {
        historyInsert.run(id, changedAt, String(source || "user"), JSON.stringify(changes));
      }
    }
    const set = entries.map(([column]) => `${column} = ?`).join(", ");
    const placeholders = trackIds.map(() => "?").join(", ");
    db.prepare(`UPDATE tracks SET ${set}, updated_at = ? WHERE id IN (${placeholders})`).run(
      ...entries.map(([, value]) => value),
      Math.floor(Date.now() / 1000),
      ...trackIds,
    );
    for (const id of trackIds) {
      for (const plan of creditPlans) {
        if (!plan.displayText.trim() || plan.credits.length === 0) {
          db.prepare(
            `
            DELETE FROM track_artist_credit_sets
            WHERE track_id = ? AND scope = ?
          `,
          ).run(id, plan.scope);
          continue;
        }
        replaceTrackArtistCredits(db, {
          trackId: id,
          scope: plan.scope,
          displayText: plan.displayText,
          credits: plan.credits,
          provenance: String(source || "user"),
          confidence: 100,
          needsReview: false,
        });
      }
      refreshSearchText(db, id);
    }
  });
  updateDatabase();

  const fileUpdates = { ...normalizedUpdates };
  if (hasOwn(normalizedUpdates, "artists")) {
    fileUpdates.albumArtist = normalizedUpdates.artists;
  }
  for (const plan of creditPlans) {
    fileUpdates[plan.creditsKey] = plan.credits;
  }
  const sourceQuery = db.prepare("SELECT source_path FROM tracks WHERE id = ?");
  const errorUpdate = db.prepare("UPDATE tracks SET last_write_error = ? WHERE id = ?");
  let filesWritten = 0;
  const fileWriteErrors = [];
  for (const id of trackIds) {
    const storedSourcePath = sourceQuery.get(id)?.source_path;
    if (!storedSourcePath) continue;
    const sourcePath = resolveTrackPath(dbPath, storedSourcePath);
    try {
      await writeMetadataToFile(sourcePath, fileUpdates);
      errorUpdate.run(null, id);
      filesWritten += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errorUpdate.run(message, id);
      fileWriteErrors.push({
        trackId: id,
        fileName: path.basename(sourcePath),
        message,
        reason: await tagWriteFailureReason(sourcePath),
      });
      console.warn(`Failed to write metadata to ${sourcePath}:`, error);
    }
  }
  return { updated: trackIds.length, filesWritten, fileWriteErrors };
};

export const createBackend = ({
  cacheDir,
  emit,
  keyFinder,
  waveformCacheDir,
  artistProfileCacheDir,
  metadataFetchImpl,
  musicBrainzIntervalMs,
  castService: castServiceOverride,
  dlnaService: dlnaServiceOverride,
  acoustIdService: acoustIdServiceOverride,
  scrobbleService: scrobbleServiceOverride,
  scrobbleCredentialsPath = null,
  safeStorage = null,
  openExternal = null,
  appVersion,
  fpcalcBinaryDirectories = [],
  dbPath: configuredDbPath,
  getDbPath = () => configuredDbPath,
  pathAccess: pathAccessOverride,
  userDataDir,
}) => {
  const artistCacheDir = artistProfileCacheDir ?? path.join(path.dirname(cacheDir), "artists");
  const restoredArtworkDir = path.join(path.dirname(cacheDir), "restored-artwork");
  // The database location belongs to the main process; a dbPath sent by the
  // renderer is discarded in invoke() and replaced with this one.
  const currentDbPath = () => {
    const value = getDbPath();
    if (typeof value !== "string" || !path.isAbsolute(value)) {
      throw new Error("The library database location is not configured");
    }
    return path.resolve(value);
  };
  const currentLibraryRoot = () => {
    try {
      return getLibraryRoot(currentDbPath());
    } catch {
      return null;
    }
  };
  const artworkRoots = () =>
    [cacheDir, artistCacheDir, restoredArtworkDir].map((root) => path.resolve(root));
  const isInsideArtworkRoot = (filePath) => {
    const candidate = normalizeAccessPath(filePath);
    return (
      Boolean(candidate) &&
      artworkRoots().some((root) => {
        const relative = path.relative(root, candidate);
        return (
          relative !== "" &&
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      })
    );
  };
  const IMAGE_EXTENSIONS = new Set([".gif", ".jpeg", ".jpg", ".png", ".webp"]);
  const referencedPathCache = new Set();
  // Inbox tracks and artwork written by older versions can live outside the
  // library root and caches. They are still usable because the database (which
  // only main-process code populates with validated paths) points at them.
  const isDatabaseReferencedPath = (filePath) => {
    const key = portablePathKey(filePath);
    if (referencedPathCache.has(key)) return true;
    const dbPath = currentDbPath();
    const db = openDatabase(dbPath);
    const stored = storeTrackPath(dbPath, filePath);
    const caseInsensitive = process.platform === "win32" ? " COLLATE NOCASE" : "";
    let referenced = Boolean(
      db.prepare("SELECT 1 FROM tracks WHERE source_path = ?").get(stored) ||
      (caseInsensitive &&
        db.prepare(`SELECT 1 FROM tracks WHERE source_path = ?${caseInsensitive}`).get(stored)),
    );
    if (!referenced && IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
      referenced = Boolean(
        db
          .prepare(
            `
        SELECT 1 FROM tracks
        WHERE cover_art_path = ?${caseInsensitive} OR cover_art_thumb_path = ?${caseInsensitive}
        LIMIT 1
      `,
          )
          .get(filePath, filePath),
      );
    }
    if (referenced) {
      referencedPathCache.add(key);
      if (referencedPathCache.size > 4_096) {
        referencedPathCache.delete(referencedPathCache.values().next().value);
      }
    }
    return referenced;
  };
  const pathAccess =
    pathAccessOverride ??
    createPathAccess({
      trustedRoots: () => [...artworkRoots(), currentLibraryRoot()].filter(Boolean),
      isTrustedFile: isDatabaseReferencedPath,
    });
  /**
   * A library root sent by the renderer is honoured only when it is the root
   * the database already uses or a folder the user picked in a dialog.
   * Otherwise a script could widen the protocol's reach to the whole disk.
   */
  const authorizedLibraryRoot = (dbPath, requested, { strict = true } = {}) => {
    const candidate = String(requested ?? "").trim();
    if (!candidate) return undefined;
    const normalized = normalizeAccessPath(candidate);
    const current = getLibraryRoot(dbPath);
    if (normalized && current && portablePathKey(normalized) === portablePathKey(current)) {
      return current;
    }
    if (normalized && pathAccess.isGranted(normalized, "write")) return normalized;
    if (strict) throw createPathAccessError("library folder");
    console.warn("Ignoring a library folder that was not chosen in this session:", candidate);
    return undefined;
  };
  /** Cover paths stored on tracks must be app-owned artwork or already known. */
  const assertArtworkPath = (dbPath, value) => {
    if (value == null || value === "") return value;
    const candidate = normalizeAccessPath(String(value));
    if (candidate && isInsideArtworkRoot(candidate)) return candidate;
    if (
      candidate &&
      openDatabase(dbPath)
        .prepare(
          `
      SELECT 1 FROM tracks WHERE cover_art_path = ? OR cover_art_thumb_path = ? LIMIT 1
    `,
        )
        .get(candidate, candidate)
    ) {
      return candidate;
    }
    throw createPathAccessError("cover art file");
  };
  const trackSourcePathForId = (dbPath, trackId) => {
    const stored = openDatabase(dbPath)
      .prepare("SELECT source_path FROM tracks WHERE id = ?")
      .get(String(trackId ?? ""))?.source_path;
    try {
      return stored ? resolveTrackPath(dbPath, stored) : null;
    } catch {
      return null;
    }
  };
  // Undoing a playlist deletion re-sends the linked file path; remember the
  // paths the database held so restore_playlists accepts them afterwards.
  const grantLinkedPlaylistSources = (dbPath, playlistIds) => {
    const select = openDatabase(dbPath).prepare("SELECT source_path FROM playlists WHERE id = ?");
    for (const playlistId of playlistIds) {
      const stored = select.get(String(playlistId ?? ""))?.source_path;
      if (!stored) continue;
      try {
        pathAccess.grantFile(resolveTrackPath(dbPath, stored), { read: true, write: false });
      } catch {
        // An unresolved relative path cannot be linked again anyway.
      }
    }
  };
  /** Cast/DLNA serve files to the LAN, so they get the same checks. */
  const authorizedRemotePlayback = (dbPath, args) => {
    const fromTrack = args?.trackId ? trackSourcePathForId(dbPath, args.trackId) : null;
    const sourcePath = fromTrack ?? pathAccess.assertReadable(args?.sourcePath, "track file");
    const coverArtPath =
      args?.coverArtPath && pathAccess.canRead(args.coverArtPath)
        ? normalizeAccessPath(args.coverArtPath)
        : null;
    return { ...args, sourcePath, coverArtPath };
  };
  const artistProfiles = createArtistProfileService({ cacheDir: artistCacheDir });
  const acoustId =
    acoustIdServiceOverride ??
    createAcoustIdService({
      binaryDirectories: fpcalcBinaryDirectories,
    });
  const albumCovers = createAlbumCoverService({ cacheDir });
  const lyrics = createLyricsService();
  const fetchMusicBrainz = createMusicBrainzFetcher({
    fetchImpl: metadataFetchImpl,
    intervalMs: musicBrainzIntervalMs,
  });
  const waveformCache = createWaveformCache({
    cacheDir: waveformCacheDir ?? path.join(path.dirname(cacheDir), "waveforms"),
  });
  const castService = castServiceOverride ?? createCastService({ emit });
  const dlnaService = dlnaServiceOverride ?? createDlnaService({ emit });
  // The watcher fires outside any invoke() call, so it keeps a reference to the
  // most recent sender rather than receiving one per event.
  let lastSender = null;
  // Running file imports by renderer-chosen ID; cancel_import flags one so its
  // loop stops before the next file. Tracks imported so far are kept.
  const activeImports = new Map();
  const libraryWatcher = createLibraryWatcher({
    cacheDir,
    emit,
    getSender: () => lastSender,
  });
  const playlistSync = createPlaylistSyncService({
    cacheDir,
    emit,
    getSender: () => lastSender,
  });
  const backups = createAutomaticBackups({
    userDataDir: userDataDir ?? path.dirname(cacheDir),
    getDbPath: currentDbPath,
  });
  /**
   * Risky maintenance first writes a backup it can be undone from. Settings
   * and Smart Crates live in renderer storage, so the renderer sends them
   * along; the archive code strips secrets exactly as for manual backups. If
   * the backup fails the operation is refused instead of running unprotected.
   */
  const withSafetySnapshot = async (action, backupState, operation) => {
    try {
      await backups.createPreMaintenanceSnapshot(action, {
        settingsJson: backupState?.settingsJson,
        smartCratesJson: backupState?.smartCratesJson,
      });
    } catch (error) {
      // The prefix survives IPC (error codes do not), so the renderer can
      // explain that nothing was changed in the user's language.
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${SAFETY_BACKUP_FAILED}: ${reason}`);
    }
    return operation();
  };
  const scrobbler =
    scrobbleServiceOverride ??
    createScrobbleService({
      getDb: () => openDatabase(currentDbPath()),
      credentials: createCredentialStore({ filePath: scrobbleCredentialsPath, safeStorage }),
      openExternal,
      clientVersion: appVersion,
      onStatusChange: (status) => {
        if (lastSender && !lastSender.isDestroyed?.()) {
          emit(lastSender, "muro://scrobble-status", status);
        }
      },
    });

  // Imports one file at a time, reporting progress; a cancelled import stops
  // before the next file and returns what it imported so far.
  const importFilesWithProgress = async (
    { paths, dbPath, libraryFolder, importKey = null, importState = null },
    sender,
  ) => {
    const failures = [];
    const inputPaths = (Array.isArray(paths) ? paths : []).filter((inputPath) => {
      if (pathAccess.canRead(inputPath)) return true;
      failures.push({
        path: String(inputPath ?? ""),
        message: createPathAccessError("file or folder").message,
      });
      return false;
    });
    const normalizedLibraryFolder = authorizedLibraryRoot(dbPath, libraryFolder);
    const audioPaths = await collectAudioPaths(inputPaths);
    if (normalizedLibraryFolder) {
      configureLibraryRoot(dbPath, normalizedLibraryFolder);
    }
    const imported = [];
    for (let index = 0; index < audioPaths.length; index += 1) {
      if (importState?.cancelled) break;
      try {
        const audioPath = audioPaths[index];
        const track = await importAudioFile(dbPath, audioPath, cacheDir);
        if (track) imported.push(track);
      } catch (error) {
        console.warn(`Failed to import ${audioPaths[index]}:`, error);
        failures.push({
          path: audioPaths[index],
          message: error instanceof Error ? error.message : String(error),
        });
      }
      emit(sender, "muro://import-progress", {
        imported: index + 1,
        total: audioPaths.length,
        phase: "importing",
        importId: importKey,
      });
    }
    return {
      imported,
      scanned: audioPaths.length,
      failures,
      cancelled: Boolean(importState?.cancelled),
    };
  };

  const commands = {
    ...castService.commands,
    ...dlnaService.commands,
    ...scrobbler.commands,
    ...(castService.commands.cast_load_track
      ? {
          cast_load_track: (args) =>
            castService.commands.cast_load_track(authorizedRemotePlayback(currentDbPath(), args)),
        }
      : {}),
    ...(dlnaService.commands.dlna_load_track
      ? {
          dlna_load_track: (args) =>
            dlnaService.commands.dlna_load_track(authorizedRemotePlayback(currentDbPath(), args)),
        }
      : {}),
    async import_files({ paths, dbPath, libraryFolder, importId }, sender) {
      const importKey = typeof importId === "string" && importId ? importId.slice(0, 100) : null;
      const importState = { cancelled: false };
      if (importKey) activeImports.set(importKey, importState);
      try {
        return await importFilesWithProgress(
          { paths, dbPath, libraryFolder, importKey, importState },
          sender,
        );
      } finally {
        if (importKey && activeImports.get(importKey) === importState) {
          activeImports.delete(importKey);
        }
      }
    },
    cancel_import({ importId }) {
      const importState = typeof importId === "string" ? activeImports.get(importId) : undefined;
      if (importState) importState.cancelled = true;
      return { cancelled: Boolean(importState) };
    },

    load_tracks: ({ dbPath, libraryRoot, artistSeparatorExceptions }) =>
      loadTracks(
        dbPath,
        authorizedLibraryRoot(dbPath, libraryRoot, { strict: false }),
        artistSeparatorExceptions,
      ),
    load_playlists: ({ dbPath, libraryRoot }) =>
      loadPlaylists(dbPath, authorizedLibraryRoot(dbPath, libraryRoot, { strict: false })),
    load_recently_played: ({ dbPath, limit, libraryRoot, artistSeparatorExceptions }) =>
      loadRecentlyPlayed(
        dbPath,
        limit,
        authorizedLibraryRoot(dbPath, libraryRoot, { strict: false }),
        artistSeparatorExceptions,
      ),
    migrate_artist_credits: ({ dbPath, artistSeparatorExceptions }) =>
      migrateStructuredArtistCredits(dbPath, artistSeparatorExceptions),
    merge_artists: ({
      dbPath,
      sourceArtistId,
      sourceMusicBrainzId,
      targetArtistId,
      targetMusicBrainzId,
    }) =>
      mergeArtistEntities(dbPath, {
        sourceArtistId,
        sourceMusicBrainzId,
        targetArtistId,
        targetMusicBrainzId,
      }),
    create_library_backup: ({ dbPath, destinationPath, settingsJson, smartCratesJson }) =>
      createLibraryBackup({
        dbPath,
        destinationPath: pathAccess.assertWritable(destinationPath, "backup destination"),
        settingsJson,
        smartCratesJson,
      }),
    restore_library_backup: async ({ dbPath, archivePath, backupState }) => {
      const readableArchivePath = pathAccess.assertReadable(archivePath, "backup archive");
      const result = await withSafetySnapshot("restore", backupState, () =>
        restoreLibraryBackup({
          dbPath,
          archivePath: readableArchivePath,
          artworkRoot: path.dirname(cacheDir),
        }),
      );
      referencedPathCache.clear();
      return result;
    },
    get_backup_status: () => backups.status(),
    set_backup_schedule: ({ frequency, retention }) =>
      backups.setSchedule({ frequency, retention }),
    /** The renderer asks hourly; whether a backup is due is decided here. */
    run_scheduled_backup: ({ settingsJson, smartCratesJson, force }) =>
      backups.runScheduled({ settingsJson, smartCratesJson, force: force === true }),
    load_cached_artist_profiles: ({ dbPath }) =>
      artistProfiles.loadCachedProfiles(openDatabase(dbPath)),
    get_artist_profile: ({
      dbPath,
      artistName,
      artistId,
      musicBrainzId,
      force,
      fanartApiKey,
      lastFmApiKey,
      theAudioDbApiKey,
    }) =>
      artistProfiles.getProfile(openDatabase(dbPath), artistName, {
        artistId,
        musicBrainzId,
        force: Boolean(force),
        fanartApiKey,
        lastFmApiKey,
        theAudioDbApiKey,
      }),
    search_artist_images: ({
      dbPath,
      artistName,
      artistId,
      musicBrainzId,
      braveSearchApiKey,
      fanartApiKey,
      lastFmApiKey,
      theAudioDbApiKey,
    }) =>
      artistProfiles.searchImages(openDatabase(dbPath), artistName, {
        artistId,
        musicBrainzId,
        braveSearchApiKey,
        fanartApiKey,
        lastFmApiKey,
        theAudioDbApiKey,
      }),
    set_artist_image: ({ dbPath, artistName, artistId, musicBrainzId, candidate }) =>
      artistProfiles.setImage(openDatabase(dbPath), artistName, candidate, {
        artistId,
        musicBrainzId,
      }),
    scan_artist_profiles: ({ dbPath, fanartApiKey, lastFmApiKey, theAudioDbApiKey, limit }) =>
      artistProfiles.scanProfiles(openDatabase(dbPath), {
        fanartApiKey,
        lastFmApiKey,
        theAudioDbApiKey,
        limit,
      }),
    fetch_track_cover_art: ({ dbPath, trackId, album, artist }) =>
      albumCovers.fetchCoverForTrack(openDatabase(dbPath), {
        trackId,
        album,
        artist,
      }),
    search_album_cover_images: ({ album, artist, braveSearchApiKey }) =>
      albumCovers.searchBraveCovers({
        album,
        artist,
        apiKey: braveSearchApiKey,
      }),
    cache_album_cover_candidate: ({ candidate }) => albumCovers.cacheCoverCandidate(candidate),
    load_track_lyrics: ({ dbPath, trackId, allowOnline }) =>
      lyrics.loadTrackLyrics(openDatabase(dbPath), { trackId, allowOnline }),
    search_track_metadata: ({ title, artist, album }) =>
      searchTrackMetadata({ title, artist, album }, fetchMusicBrainz),
    search_album_metadata: ({ album, artist }) =>
      searchAlbumMetadata({ album, artist }, fetchMusicBrainz),
    load_album_metadata: ({ releaseId }) => loadAlbumMetadata({ releaseId }, fetchMusicBrainz),
    identify_track_acoustid: ({ dbPath, trackId, clientKey, force }) =>
      acoustId.identifyTrack(openDatabase(dbPath), { trackId, clientKey, force }),

    clear_tracks: async ({ dbPath }) => {
      referencedPathCache.clear();
      const db = openDatabase(dbPath);
      db.transaction(() => {
        db.prepare("DELETE FROM tracks").run();
        db.prepare("DELETE FROM artist_identity_bindings").run();
        db.prepare("DELETE FROM artist_entities").run();
        db.prepare("DELETE FROM artist_profiles").run();
        db.prepare("DELETE FROM album_cover_cache").run();
      })();
      if (fs.existsSync(cacheDir)) {
        for (const entry of fs.readdirSync(cacheDir)) {
          const candidate = path.join(cacheDir, entry);
          if (fs.statSync(candidate).isFile()) fs.unlinkSync(candidate);
        }
      }
      await waveformCache.clear();
      await fs.promises.rm(artistCacheDir, { recursive: true, force: true });
    },

    accept_tracks: ({ dbPath, trackIds, organize, libraryFolder, backupState }) => {
      const authorizedFolder = authorizedLibraryRoot(dbPath, libraryFolder);
      const accept = () =>
        acceptInboxTracks({ dbPath, trackIds, organize, libraryFolder: authorizedFolder });
      // Organizing renames files into the album structure. A plain accept
      // only adopts Inbox files and is not treated as maintenance.
      if (!organize || !Array.isArray(trackIds) || trackIds.length === 0) return accept();
      return withSafetySnapshot("organize", backupState, accept);
    },
    validate_library_structure: ({ dbPath, libraryRoot }) =>
      validateLibraryStructure({ dbPath, libraryRoot: authorizedLibraryRoot(dbPath, libraryRoot) }),
    repair_library_structure: ({ dbPath, libraryRoot, trackIds, backupState }) => {
      const authorizedRoot = authorizedLibraryRoot(dbPath, libraryRoot);
      const repair = () =>
        repairLibraryStructure({ dbPath, libraryRoot: authorizedRoot, trackIds });
      if (!Array.isArray(trackIds) || trackIds.length === 0) return repair();
      return withSafetySnapshot("organize", backupState, repair);
    },
    unaccept_tracks: ({ dbPath, trackIds }) =>
      bulkTrackOperation(
        dbPath,
        trackIds,
        "UPDATE tracks SET import_status = 'staged' WHERE id IN",
      ),
    reject_tracks: ({ dbPath, trackIds }) => {
      referencedPathCache.clear();
      return bulkTrackOperation(dbPath, trackIds, "DELETE FROM tracks WHERE id IN");
    },
    delete_tracks: async ({ dbPath, trackIds, deleteFromDisk, backupState }) => {
      const ids = [
        ...new Set(
          (Array.isArray(trackIds) ? trackIds : []).map((id) => String(id)).filter(Boolean),
        ),
      ];
      if (ids.length === 0) return { deletedTrackIds: [], failures: [] };
      // Deleted files cannot come back, but their metadata, ratings and
      // playlist entries can be restored from the safety backup.
      if (deleteFromDisk) await withSafetySnapshot("delete", backupState, () => undefined);
      referencedPathCache.clear();

      let deletedTrackIds = ids;
      const failures = [];
      if (deleteFromDisk) {
        const db = openDatabase(dbPath);
        const findTrack = db.prepare("SELECT id, source_path FROM tracks WHERE id = ?");
        deletedTrackIds = [];
        for (const id of ids) {
          const row = findTrack.get(id);
          if (!row) continue;
          const sourcePath = resolveTrackPath(dbPath, row.source_path);
          try {
            await fs.promises.unlink(sourcePath);
            await waveformCache.invalidateSource(sourcePath);
            deletedTrackIds.push(id);
          } catch (error) {
            if (error?.code === "ENOENT") {
              await waveformCache.invalidateSource(sourcePath);
              deletedTrackIds.push(id);
              continue;
            }
            failures.push({
              trackId: id,
              path: sourcePath,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      bulkTrackOperation(dbPath, deletedTrackIds, "DELETE FROM tracks WHERE id IN");
      return { deletedTrackIds, failures };
    },

    create_playlist: async ({ dbPath, id, name, folderId, sortOrder, sourcePath }) => {
      const db = openDatabase(dbPath);
      const linkedSourcePath = sourcePath
        ? storeTrackPath(dbPath, pathAccess.assertReadable(String(sourcePath), "playlist file"))
        : null;
      const result = withPlaylistHistory(db, `Create playlist: ${String(name).trim()}`, () => {
        const targetFolderId = folderId || null;
        const nextSortOrder = Number.isInteger(sortOrder)
          ? sortOrder
          : db
              .prepare(
                `
              SELECT COALESCE(MAX(sort_order), -1) + 1 AS next
              FROM playlists
              WHERE folder_id = ? OR (folder_id IS NULL AND ? IS NULL)
            `,
              )
              .get(targetFolderId, targetFolderId).next;
        db.prepare(
          `
          INSERT INTO playlists(
            id, name, folder_id, sort_order, source_path, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?)
        `,
        ).run(
          id,
          String(name).trim(),
          targetFolderId,
          nextSortOrder,
          linkedSourcePath,
          Math.floor(Date.now() / 1000),
        );
      });
      await playlistSync.refreshSources({ dbPath, syncChanged: false });
      return result;
    },
    update_playlist: ({ dbPath, playlistId, name, folderId, sortOrder }) => {
      const db = openDatabase(dbPath);
      return withPlaylistHistory(
        db,
        name !== undefined ? "Rename playlist" : "Move playlist",
        () => {
          if (name !== undefined) {
            db.prepare("UPDATE playlists SET name = ? WHERE id = ?").run(
              String(name).trim(),
              playlistId,
            );
          }
          if (folderId !== undefined) {
            const targetFolderId = folderId || null;
            const nextSortOrder = Number.isInteger(sortOrder)
              ? sortOrder
              : db
                  .prepare(
                    `
                SELECT COALESCE(MAX(sort_order), -1) + 1 AS next
                FROM playlists
                WHERE folder_id = ? OR (folder_id IS NULL AND ? IS NULL)
              `,
                  )
                  .get(targetFolderId, targetFolderId).next;
            db.prepare("UPDATE playlists SET folder_id = ?, sort_order = ? WHERE id = ?").run(
              targetFolderId,
              nextSortOrder,
              playlistId,
            );
          } else if (Number.isInteger(sortOrder)) {
            db.prepare("UPDATE playlists SET sort_order = ? WHERE id = ?").run(
              sortOrder,
              playlistId,
            );
          }
        },
      );
    },
    reorder_playlists: ({ dbPath, items }) => {
      const db = openDatabase(dbPath);
      const update = db.prepare("UPDATE playlists SET folder_id = ?, sort_order = ? WHERE id = ?");
      withPlaylistHistory(db, "Reorder playlists", () => {
        for (const item of Array.isArray(items) ? items : []) {
          update.run(item.folderId || null, Number(item.sortOrder) || 0, item.id);
        }
      });
    },
    delete_playlist: async ({ dbPath, playlistId }) => {
      const db = openDatabase(dbPath);
      grantLinkedPlaylistSources(dbPath, [playlistId]);
      const result = withPlaylistHistory(db, "Delete playlist", () =>
        db.prepare("DELETE FROM playlists WHERE id = ?").run(playlistId),
      );
      await playlistSync.refreshSources({ dbPath, syncChanged: false });
      return result;
    },
    delete_playlists: async ({ dbPath, playlistIds }) => {
      const ids = [
        ...new Set(
          (Array.isArray(playlistIds) ? playlistIds : []).map((id) => String(id)).filter(Boolean),
        ),
      ];
      if (ids.length === 0) return { deleted: 0 };
      const db = openDatabase(dbPath);
      grantLinkedPlaylistSources(dbPath, ids);
      const placeholders = ids.map(() => "?").join(", ");
      const result = withPlaylistHistory(db, `Delete ${ids.length} playlists`, () => {
        const result = db
          .prepare(`DELETE FROM playlists WHERE id IN (${placeholders})`)
          .run(...ids);
        return { deleted: Number(result.changes) || 0 };
      });
      await playlistSync.refreshSources({ dbPath, syncChanged: false });
      return result;
    },
    restore_playlists: async ({ dbPath, playlists }) => {
      const requested = Array.isArray(playlists) ? playlists : [];
      if (requested.length === 0) return { restored: 0 };
      const db = openDatabase(dbPath);
      const existingTrackIds = new Set(
        db
          .prepare("SELECT id FROM tracks")
          .all()
          .map((row) => String(row.id)),
      );
      const insertPlaylist = db.prepare(`
        INSERT INTO playlists(
          id, name, folder_id, sort_order, source_path, source_mtime_ms,
          source_size, source_sync_error, last_synced_at, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertTrack = db.prepare(`
        INSERT INTO playlist_tracks(playlist_id, track_id, position)
        VALUES (?, ?, ?)
      `);
      const result = withPlaylistHistory(db, `Restore ${requested.length} playlists`, () => {
        let restored = 0;
        for (const playlist of requested) {
          const id = String(playlist?.id ?? "");
          const name = String(playlist?.name ?? "").trim();
          if (!id || !name) throw new Error("Invalid playlist restore payload");
          insertPlaylist.run(
            id,
            name,
            playlist.folderId ? String(playlist.folderId) : null,
            Number(playlist.sortOrder) || 0,
            playlist.sourcePath
              ? storeTrackPath(
                  dbPath,
                  pathAccess.assertReadable(String(playlist.sourcePath), "playlist file"),
                )
              : null,
            playlist.sourceMtimeMs == null ? null : Number(playlist.sourceMtimeMs),
            playlist.sourceSize == null ? null : Number(playlist.sourceSize),
            playlist.sourceSyncError == null ? null : String(playlist.sourceSyncError),
            playlist.lastSyncedAt == null ? null : Number(playlist.lastSyncedAt),
            Math.floor(Date.now() / 1000),
          );
          const trackIds = [
            ...new Set(
              (Array.isArray(playlist.trackIds) ? playlist.trackIds : [])
                .map((trackId) => String(trackId))
                .filter((trackId) => existingTrackIds.has(trackId)),
            ),
          ];
          trackIds.forEach((trackId, position) => insertTrack.run(id, trackId, position));
          restored += 1;
        }
        return { restored };
      });
      await playlistSync.refreshSources({ dbPath, syncChanged: false });
      return result;
    },
    create_playlist_folder: ({ dbPath, id, name, parentId, sortOrder }) => {
      const db = openDatabase(dbPath);
      const targetParentId = parentId || null;
      const nextSortOrder = Number.isInteger(sortOrder)
        ? sortOrder
        : db
            .prepare(
              `
            SELECT COALESCE(MAX(sort_order), -1) + 1 AS next
            FROM playlist_folders
            WHERE parent_id = ? OR (parent_id IS NULL AND ? IS NULL)
          `,
            )
            .get(targetParentId, targetParentId).next;
      return withPlaylistHistory(db, `Create playlist folder: ${String(name).trim()}`, () =>
        db
          .prepare(
            `
          INSERT INTO playlist_folders(id, name, parent_id, sort_order, created_at)
          VALUES (?, ?, ?, ?, ?)
        `,
          )
          .run(
            id,
            String(name).trim(),
            targetParentId,
            nextSortOrder,
            Math.floor(Date.now() / 1000),
          ),
      );
    },
    update_playlist_folder: ({ dbPath, folderId, name, parentId, sortOrder }) => {
      const db = openDatabase(dbPath);
      return withPlaylistHistory(
        db,
        name !== undefined ? "Rename playlist folder" : "Move playlist folder",
        () => {
          if (name !== undefined) {
            db.prepare("UPDATE playlist_folders SET name = ? WHERE id = ?").run(
              String(name).trim(),
              folderId,
            );
          }
          if (parentId !== undefined) {
            db.prepare("UPDATE playlist_folders SET parent_id = ? WHERE id = ?").run(
              parentId || null,
              folderId,
            );
          }
          if (Number.isInteger(sortOrder)) {
            db.prepare("UPDATE playlist_folders SET sort_order = ? WHERE id = ?").run(
              sortOrder,
              folderId,
            );
          }
        },
      );
    },
    delete_playlist_folder: ({ dbPath, folderId }) => {
      const db = openDatabase(dbPath);
      return withPlaylistHistory(db, "Delete playlist folder", () => {
        const parentId =
          db.prepare("SELECT parent_id FROM playlist_folders WHERE id = ?").get(folderId)
            ?.parent_id ?? null;
        let playlistSortOrder = db
          .prepare(
            `
          SELECT COALESCE(MAX(sort_order), -1) + 1 AS next
          FROM playlists
          WHERE folder_id = ? OR (folder_id IS NULL AND ? IS NULL)
        `,
          )
          .get(parentId, parentId).next;
        const movePlaylist = db.prepare(
          "UPDATE playlists SET folder_id = ?, sort_order = ? WHERE id = ?",
        );
        for (const playlist of db
          .prepare(
            `
          SELECT id FROM playlists WHERE folder_id = ? ORDER BY sort_order, id
        `,
          )
          .all(folderId)) {
          movePlaylist.run(parentId, playlistSortOrder, playlist.id);
          playlistSortOrder += 1;
        }
        let folderSortOrder = db
          .prepare(
            `
          SELECT COALESCE(MAX(sort_order), -1) + 1 AS next
          FROM playlist_folders
          WHERE id <> ? AND (parent_id = ? OR (parent_id IS NULL AND ? IS NULL))
        `,
          )
          .get(folderId, parentId, parentId).next;
        const moveFolder = db.prepare(
          "UPDATE playlist_folders SET parent_id = ?, sort_order = ? WHERE id = ?",
        );
        for (const folder of db
          .prepare(
            `
          SELECT id FROM playlist_folders WHERE parent_id = ? ORDER BY sort_order, id
        `,
          )
          .all(folderId)) {
          moveFolder.run(parentId, folderSortOrder, folder.id);
          folderSortOrder += 1;
        }
        db.prepare("DELETE FROM playlist_folders WHERE id = ?").run(folderId);
      });
    },
    list_playlist_files: ({ directoryPath }) =>
      listPlaylistFilesForImport(pathAccess.assertReadable(directoryPath, "playlist folder")),
    import_playlist_file: ({ dbPath, filePath }) =>
      readPlaylistForImport(dbPath, pathAccess.assertReadable(filePath, "playlist file")),
    configure_playlist_sync: ({ dbPath }) =>
      playlistSync.refreshSources({ dbPath, syncChanged: true }),
    sync_playlist_source: ({ dbPath, playlistId }) =>
      playlistSync.syncPlaylist({ dbPath, playlistId, force: true, reason: "manual" }),
    export_playlist_file: ({ dbPath, playlistId, filePath }) =>
      exportPlaylistFile(
        dbPath,
        playlistId,
        pathAccess.assertWritable(filePath, "playlist export destination"),
      ),
    export_all_playlists: ({ dbPath, destinationPath }) =>
      exportAllPlaylists({
        dbPath,
        destinationPath: pathAccess.assertWritable(destinationPath, "export folder"),
      }),
    export_itunes_library: ({ dbPath, destinationPath }) =>
      exportItunesLibrary({
        dbPath,
        destinationPath: pathAccess.assertWritable(destinationPath, "export destination"),
      }),
    export_organized_library: (
      { dbPath, destinationPath, useAsCurrentLibrary, backupState },
      sender,
    ) => {
      const writableDestination = pathAccess.assertWritable(destinationPath, "export folder");
      const exportLibrary = () =>
        exportOrganizedLibrary({
          dbPath,
          destinationPath: writableDestination,
          useAsCurrentLibrary: Boolean(useAsCurrentLibrary),
          onProgress: (progress) => emit(sender, "muro://library-export-progress", progress),
        });
      // Switching to the exported copy rewrites every track path.
      if (!useAsCurrentLibrary) return exportLibrary();
      return withSafetySnapshot("organize", backupState, exportLibrary);
    },
    add_tracks_to_playlist: ({ dbPath, playlistId, trackIds }) => {
      if (!trackIds.length) return;
      const db = openDatabase(dbPath);
      return withPlaylistHistory(db, "Add tracks to playlist", () => {
        let position = db
          .prepare(
            "SELECT COALESCE(MAX(position), -1) + 1 AS next FROM playlist_tracks WHERE playlist_id = ?",
          )
          .get(playlistId).next;
        const exists = db.prepare(
          "SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
        );
        const insert = db.prepare(
          "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?, ?, ?)",
        );
        for (const trackId of [...new Set(trackIds)]) {
          if (exists.get(playlistId, trackId)) continue;
          insert.run(playlistId, trackId, position++);
        }
      });
    },
    set_playlist_tracks: ({ dbPath, playlistId, trackIds }) => {
      const db = openDatabase(dbPath);
      const ids = [
        ...new Set(
          (Array.isArray(trackIds) ? trackIds : []).map((id) => String(id)).filter(Boolean),
        ),
      ];
      return withPlaylistHistory(db, "Reorder playlist tracks", () => {
        db.prepare("DELETE FROM playlist_tracks WHERE playlist_id = ?").run(playlistId);
        const insert = db.prepare(
          "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?, ?, ?)",
        );
        ids.forEach((trackId, position) => insert.run(playlistId, trackId, position));
      });
    },
    remove_last_tracks_from_playlist: ({ dbPath, playlistId, count }) => {
      const db = openDatabase(dbPath);
      return withPlaylistHistory(db, "Remove tracks from playlist", () =>
        db
          .prepare(
            `
          DELETE FROM playlist_tracks WHERE rowid IN (
            SELECT rowid FROM playlist_tracks WHERE playlist_id = ?
            ORDER BY position DESC LIMIT ?
          )
        `,
          )
          .run(playlistId, Math.max(0, Number(count) || 0)),
      );
    },

    update_track_metadata: ({ dbPath, trackIds, updates }) => {
      const checkedUpdates = { ...(updates ?? {}) };
      for (const key of ["coverArtPath", "coverArtThumbPath"]) {
        if (hasOwn(checkedUpdates, key)) {
          checkedUpdates[key] = assertArtworkPath(dbPath, checkedUpdates[key]);
        }
      }
      return updateTrackMetadata(dbPath, trackIds, checkedUpdates);
    },
    list_metadata_history: ({ dbPath, trackId, limit }) => {
      const db = openDatabase(dbPath);
      const bounded = Math.max(1, Math.min(Number(limit) || 100, 500));
      const where = trackId ? "WHERE h.track_id = ?" : "";
      return db
        .prepare(
          `
        SELECT h.id, h.track_id, h.changed_at, h.source, h.changes_json,
               t.title, t.artist
        FROM metadata_change_history h
        LEFT JOIN tracks t ON t.id = h.track_id
        ${where}
        ORDER BY h.id DESC
        LIMIT ?
      `,
        )
        .all(...(trackId ? [trackId, bounded] : [bounded]))
        .map((row) => ({
          id: Number(row.id),
          trackId: String(row.track_id),
          changedAt: String(row.changed_at),
          source: String(row.source),
          changes: JSON.parse(row.changes_json),
          title: row.title ?? "Unknown Title",
          artist: row.artist ?? "Unknown Artist",
        }));
    },
    rollback_metadata_change: async ({ dbPath, historyId, field }) => {
      const row = openDatabase(dbPath)
        .prepare(
          `
        SELECT track_id, changes_json FROM metadata_change_history WHERE id = ?
      `,
        )
        .get(historyId);
      if (!row) throw new Error("Metadata history entry was not found");
      const changes = JSON.parse(row.changes_json);
      if (!allowedUpdates[field] || !Object.hasOwn(changes, field)) {
        throw new Error("That field is not part of this metadata change");
      }
      const change = changes[field];
      const rollbackUpdates = { [field]: change.before };
      if (field === "artist" && Array.isArray(change.beforeCredits)) {
        rollbackUpdates.artistCredits = change.beforeCredits;
      }
      if ((field === "artists" || field === "albumArtist") && Array.isArray(change.beforeCredits)) {
        rollbackUpdates.albumArtistCredits = change.beforeCredits;
      }
      const trackId = String(row.track_id);
      const result = await updateTrackMetadata(dbPath, [trackId], rollbackUpdates, "rollback");
      // The caller needs the applied updates to retry a failed tag write.
      return { ...result, trackId, updates: rollbackUpdates };
    },
    list_playlist_history: ({ dbPath, limit }) => listPlaylistHistory(openDatabase(dbPath), limit),
    undo_playlist_history: async ({ dbPath }) => {
      const result = undoPlaylistHistory(openDatabase(dbPath));
      await playlistSync.refreshSources({ dbPath, syncChanged: false });
      return result;
    },
    redo_playlist_history: async ({ dbPath }) => {
      const result = redoPlaylistHistory(openDatabase(dbPath));
      await playlistSync.refreshSources({ dbPath, syncChanged: false });
      return result;
    },
    create_playlist_snapshot: ({ dbPath, name }) =>
      createPlaylistSnapshot(openDatabase(dbPath), name),
    list_playlist_snapshots: ({ dbPath }) => listPlaylistSnapshots(openDatabase(dbPath)),
    restore_playlist_snapshot: async ({ dbPath, snapshotId }) => {
      const result = restorePlaylistSnapshot(openDatabase(dbPath), snapshotId);
      await playlistSync.refreshSources({ dbPath, syncChanged: false });
      return result;
    },
    delete_playlist_snapshot: ({ dbPath, snapshotId }) =>
      deletePlaylistSnapshot(openDatabase(dbPath), snapshotId),
    update_track_analysis: ({ dbPath, trackId, bpm, key }) => {
      const db = openDatabase(dbPath);
      db.prepare("UPDATE tracks SET bpm = ?, key = ?, updated_at = ? WHERE id = ?").run(
        bpm ?? null,
        key ?? null,
        Math.floor(Date.now() / 1000),
        trackId,
      );
      // BPM and key are searchable, so the index must see the new values.
      refreshSearchText(db, trackId);
    },
    update_track_cues: ({ dbPath, trackId, cues }) => {
      if (typeof trackId !== "string" || !trackId) throw new Error("A track is required");
      const db = openDatabase(dbPath);
      const row = db.prepare("SELECT duration_seconds FROM tracks WHERE id = ?").get(trackId);
      if (!row) throw new Error("The track is no longer in the library");
      const saved = validateTrackCues(cues, row.duration_seconds);
      db.prepare("UPDATE tracks SET dj_cues_json = ? WHERE id = ?").run(JSON.stringify(saved), trackId);
      return saved;
    },
    update_track_beat_grid: ({ dbPath, trackId, beatGridJson }) => {
      const invalid = () => new Error("Invalid beat grid payload");
      if (typeof trackId !== "string" || trackId.length === 0) throw invalid();
      if (typeof beatGridJson !== "string" || beatGridJson.length > 4096) throw invalid();
      let parsed;
      try {
        parsed = JSON.parse(beatGridJson);
      } catch {
        throw invalid();
      }
      if (parsed == null || typeof parsed !== "object" || typeof parsed.bpm !== "number") {
        throw invalid();
      }
      const result = openDatabase(dbPath)
        .prepare("UPDATE tracks SET beat_grid_json = ?, updated_at = ? WHERE id = ?")
        .run(beatGridJson, Math.floor(Date.now() / 1000), trackId);
      return { updated: result.changes > 0 };
    },
    /**
     * Stat every library track and record whether its file is still there.
     * Inbox entries are included because a staged file can vanish too.
     */
    verify_library_files: ({ dbPath }) => {
      const db = openDatabase(dbPath);
      const rows = db.prepare("SELECT id, source_path, is_missing FROM tracks").all();
      const mark = db.prepare("UPDATE tracks SET is_missing = ? WHERE id = ?");

      let missing = 0;
      let restored = 0;
      let stillMissing = 0;
      db.transaction(() => {
        for (const row of rows) {
          const sourcePath = resolveLibraryPath(dbPath, row.source_path);
          const exists = path.isAbsolute(sourcePath) && fs.existsSync(sourcePath);
          const wasMissing = Number(row.is_missing) === 1;
          if (!exists) {
            stillMissing += 1;
            if (!wasMissing) {
              mark.run(1, row.id);
              missing += 1;
            }
          } else if (wasMissing) {
            mark.run(0, row.id);
            restored += 1;
          }
        }
      })();

      return { checked: rows.length, newlyMissing: missing, restored, missing: stillMissing };
    },

    list_missing_tracks: ({ dbPath }) =>
      openDatabase(dbPath)
        .prepare(
          `
        SELECT id, title, artist, album, source_path, filename, duration_seconds
        FROM tracks
        WHERE is_missing = 1
        ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, track_number
      `,
        )
        .all()
        .map((row) => ({
          id: String(row.id),
          title: row.title || "",
          artist: row.artist || "",
          album: row.album || "",
          source_path: resolveLibraryPath(dbPath, row.source_path),
          filename: row.filename || "",
          duration_seconds: row.duration_seconds || 0,
        })),

    /** Point a track at a new file. The replacement must actually exist. */
    relink_track: ({ dbPath, trackId, newPath }) => {
      if (typeof trackId !== "string" || !trackId) throw new Error("A track is required");
      const resolved = pathAccess.assertReadable(String(newPath ?? ""), "replacement file");
      referencedPathCache.clear();
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error("The selected file does not exist");
      }
      if (!AUDIO_EXTENSIONS.has(path.extname(resolved).toLowerCase())) {
        throw new Error("The selected file is not a supported audio format");
      }

      const db = openDatabase(dbPath);
      const storedPath = storeTrackPath(dbPath, resolved);
      const clash = db
        .prepare("SELECT id FROM tracks WHERE source_path = ? AND id != ?")
        .get(storedPath, trackId);
      if (clash) throw new Error("Another track already uses that file");

      db.prepare(
        `
        UPDATE tracks
        SET source_path = ?, filename = ?, is_missing = 0, updated_at = ?
        WHERE id = ?
      `,
      ).run(storedPath, path.basename(resolved), Math.floor(Date.now() / 1000), trackId);
      refreshSearchText(db, trackId);
      return { relinked: true, sourcePath: resolved };
    },

    /**
     * Match missing tracks against the audio files under a directory.
     *
     * A file name alone is ambiguous across a large collection, so a candidate
     * only counts when the duration also matches within a second — enough to
     * absorb decoder rounding without pairing two different songs.
     */
    auto_relink_missing: async ({ dbPath, searchDir, dryRun }) => {
      const root = normalizeAccessPath(String(searchDir ?? ""));
      if (!root) throw new Error("Choose a folder to search");
      pathAccess.assertReadable(root, "folder");
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
        throw new Error("Choose a folder to search");
      }
      referencedPathCache.clear();

      const db = openDatabase(dbPath);
      const missing = db
        .prepare(
          `
        SELECT id, filename, source_path, duration_seconds
        FROM tracks WHERE is_missing = 1
      `,
        )
        .all();
      if (missing.length === 0) return { matched: 0, relinked: 0, matches: [] };

      const candidatePaths = await collectAudioPaths([root]);
      const knownPaths = new Set(
        db
          .prepare("SELECT source_path FROM tracks WHERE is_missing = 0")
          .all()
          .map((row) => resolveLibraryPath(dbPath, row.source_path))
          .filter((sourcePath) => path.isAbsolute(sourcePath)),
      );

      const byName = new Map();
      for (const candidate of candidatePaths) {
        if (knownPaths.has(candidate)) continue;
        const key = path.basename(candidate).toLowerCase();
        const bucket = byName.get(key) ?? [];
        bucket.push(candidate);
        byName.set(key, bucket);
      }

      const update = db.prepare(`
        UPDATE tracks
        SET source_path = ?, filename = ?, is_missing = 0, updated_at = ?
        WHERE id = ?
      `);
      const matches = [];
      const taken = new Set();

      for (const track of missing) {
        const name = String(
          track.filename || path.basename(resolveLibraryPath(dbPath, track.source_path)),
        ).toLowerCase();
        if (!name) continue;
        const bucket = byName.get(name);
        if (!bucket) continue;

        const expected = Number(track.duration_seconds) || 0;
        // Without a known duration there is no safe automatic discriminator.
        // Leave the track for manual relinking rather than pairing by a common
        // file name alone.
        if (!(expected > 0)) continue;
        let chosen = null;
        for (const candidate of bucket) {
          if (taken.has(candidate)) continue;
          const probe = await readAudioDuration(candidate);
          if (!(probe > 0) || Math.abs(probe - expected) > 1) continue;
          chosen = candidate;
          break;
        }
        if (!chosen) continue;

        taken.add(chosen);
        matches.push({ trackId: String(track.id), sourcePath: chosen });
      }

      if (!dryRun && matches.length > 0) {
        const now = Math.floor(Date.now() / 1000);
        db.transaction(() => {
          for (const match of matches) {
            update.run(
              storeTrackPath(dbPath, match.sourcePath),
              path.basename(match.sourcePath),
              now,
              match.trackId,
            );
            refreshSearchText(db, match.trackId);
          }
        })();
      }

      return {
        matched: matches.length,
        relinked: dryRun ? 0 : matches.length,
        matches,
      };
    },

    update_track_loudness: ({ dbPath, trackId, integratedLufs, gainDb, peak, source }) => {
      if (typeof trackId !== "string" || trackId.length === 0) {
        throw new Error("Invalid loudness payload");
      }
      const number = (value) =>
        typeof value === "number" && Number.isFinite(value) ? value : null;
      const result = openDatabase(dbPath)
        .prepare(
          `
        UPDATE tracks SET
          loudness_lufs = ?,
          replaygain_track_gain_db = ?,
          replaygain_track_peak = ?,
          loudness_source = ?
        WHERE id = ?
      `,
        )
        .run(
          number(integratedLufs),
          number(gainDb),
          number(peak),
          source === "tag" ? "tag" : "analyzed",
          trackId,
        );
      return { updated: result.changes > 0 };
    },

    /**
     * Tracks with no usable gain value yet. Files that arrived with ReplayGain
     * tags are already covered and are not returned.
     */
    list_tracks_needing_loudness: ({ dbPath, limit }) => {
      const max = Math.max(1, Math.min(Number(limit) || 250, 2000));
      return openDatabase(dbPath)
        .prepare(
          `
        SELECT id, source_path
        FROM tracks
        WHERE replaygain_track_gain_db IS NULL
          AND import_status != 'staged'
          AND COALESCE(is_missing, 0) = 0
        ORDER BY added_at DESC
        LIMIT ?
      `,
        )
        .all(max)
        .map((row) => ({
          id: String(row.id),
          source_path: resolveTrackPath(dbPath, row.source_path),
        }));
    },

    /**
     * Album gain is the loudness of the release as a whole, so it is derived
     * from the album's combined loudness rather than by averaging track gains.
     * Tracks are grouped the way the library groups them: album artist (falling
     * back to artist) plus album title.
     */
    recompute_album_gain: ({ dbPath, referenceLufs }) => {
      const db = openDatabase(dbPath);
      const reference =
        typeof referenceLufs === "number" && Number.isFinite(referenceLufs) ? referenceLufs : -18;
      const rows = db
        .prepare(
          `
        SELECT id, album, COALESCE(NULLIF(album_artist, ''), artist) AS grouping_artist,
          loudness_lufs, replaygain_track_peak
        FROM tracks
        WHERE loudness_lufs IS NOT NULL AND album IS NOT NULL AND album != ''
      `,
        )
        .all();

      const albums = new Map();
      for (const row of rows) {
        const key = `${String(row.grouping_artist ?? "").toLowerCase()} ${String(row.album).toLowerCase()}`;
        const bucket = albums.get(key) ?? { ids: [], meanSquares: [], peak: 0 };
        bucket.ids.push(row.id);
        // Undo the log so the release's blocks average in the energy domain.
        bucket.meanSquares.push(Math.pow(10, (Number(row.loudness_lufs) + 0.691) / 10));
        const peak = Number(row.replaygain_track_peak);
        if (Number.isFinite(peak) && peak > bucket.peak) bucket.peak = peak;
        albums.set(key, bucket);
      }

      const update = db.prepare(
        "UPDATE tracks SET replaygain_album_gain_db = ?, replaygain_album_peak = ? WHERE id = ?",
      );
      let updated = 0;
      db.transaction(() => {
        for (const bucket of albums.values()) {
          const mean =
            bucket.meanSquares.reduce((sum, value) => sum + value, 0) / bucket.meanSquares.length;
          if (!(mean > 0)) continue;
          const albumLufs = -0.691 + 10 * Math.log10(mean);
          const albumGain = reference - albumLufs;
          for (const id of bucket.ids) {
            update.run(albumGain, bucket.peak || null, id);
            updated += 1;
          }
        }
      })();
      return { albums: albums.size, updated };
    },

    keyfinder_health: () => keyFinder.health(),
    start_track_analysis: ({ dbPath, tracks, settings, writeAuthorization }, sender) => {
      // The analysis engine can write key/BPM tags, so library tracks are
      // located by ID and only database tracks may be written to.
      const authorizedTracks = (Array.isArray(tracks) ? tracks : []).map((track) => {
        const sourcePath = trackSourcePathForId(dbPath, track?.id);
        if (sourcePath) return { ...track, sourcePath };
        if (writeAuthorization) throw createPathAccessError("track file");
        return { ...track, sourcePath: pathAccess.assertReadable(track?.sourcePath, "track file") };
      });
      return keyFinder.startAnalysis(
        authorizedTracks,
        sender,
        settings,
        Boolean(writeAuthorization),
      );
    },
    cancel_track_analysis: ({ jobId }) => keyFinder.cancelAnalysis(jobId),
    recycle_keyfinder: () => keyFinder.recycle(),
    generate_track_waveform: ({ sourcePath, points }) => {
      const authorizedPath = pathAccess.assertReadable(sourcePath, "track file");
      return waveformCache.getOrCreate(authorizedPath, points, (normalizedPoints) =>
        keyFinder.generateWaveform(authorizedPath, normalizedPoints),
      );
    },
    get_track_source_path: ({ dbPath, trackId }) =>
      (() => {
        const stored = openDatabase(dbPath)
          .prepare("SELECT source_path FROM tracks WHERE id = ?")
          .get(trackId)?.source_path;
        return stored ? resolveTrackPath(dbPath, stored) : null;
      })(),
    record_track_play: ({ dbPath, trackId }) => {
      const db = openDatabase(dbPath);
      return db.transaction(() => {
        const track = db
          .prepare(
            `
          SELECT id, title, artist, album, duration_seconds, added_at FROM tracks WHERE id = ?
        `,
          )
          .get(trackId);
        if (!track) throw new Error("Track was not found");
        const playedAt = new Date().toISOString();
        db.prepare(
          `
          UPDATE tracks SET last_played_at = ?, play_count = COALESCE(play_count, 0) + 1
          WHERE id = ?
        `,
        ).run(playedAt, trackId);
        const result = db
          .prepare(
            `
          INSERT INTO play_history(
            track_id, played_at, listened_seconds, duration_seconds,
            title, artist, album, track_added_at
          ) VALUES (?, ?, 30, ?, ?, ?, ?, ?)
        `,
          )
          .run(
            trackId,
            playedAt,
            track.duration_seconds ?? null,
            track.title || "Unknown Title",
            track.artist || "Unknown Artist",
            track.album || "Unknown Album",
            track.added_at ?? null,
          );
        return { historyId: Number(result.lastInsertRowid), playedAt };
      })();
    },
    update_play_history: ({ dbPath, historyId, listenedSeconds }) => {
      const value = Math.max(0, Math.min(Number(listenedSeconds) || 0, 86_400));
      const result = openDatabase(dbPath)
        .prepare(
          `
        UPDATE play_history SET listened_seconds = ? WHERE id = ?
      `,
        )
        .run(value, historyId);
      return { updated: result.changes > 0 };
    },
    load_listening_statistics: ({ dbPath }) => {
      const db = openDatabase(dbPath);
      const totals = db
        .prepare(
          `
        SELECT COALESCE(SUM(listened_seconds), 0) AS listening_seconds,
               COUNT(*) AS plays,
               COUNT(DISTINCT track_id) AS unique_tracks,
               COALESCE(SUM(
                 CASE WHEN track_added_at IS NOT NULL
                   AND julianday(played_at) - julianday(datetime(track_added_at, 'unixepoch')) BETWEEN 0 AND 30
                 THEN 1 ELSE 0 END
               ), 0) AS discovery_plays
        FROM play_history
      `,
        )
        .get();
      const top = (field) =>
        db
          .prepare(
            `
        SELECT ${field} AS name, COUNT(*) AS plays,
               COALESCE(SUM(listened_seconds), 0) AS listening_seconds
        FROM play_history
        GROUP BY ${field}
        ORDER BY listening_seconds DESC, plays DESC, name COLLATE NOCASE
        LIMIT 10
      `,
          )
          .all()
          .map((row) => ({
            name: String(row.name),
            plays: Number(row.plays),
            listeningSeconds: Number(row.listening_seconds),
          }));
      const monthlyRows = new Map(
        db
          .prepare(
            `
        SELECT strftime('%Y-%m', played_at) AS month,
               COUNT(*) AS plays,
               COALESCE(SUM(listened_seconds), 0) AS listening_seconds
        FROM play_history
        WHERE played_at >= datetime('now', '-11 months', 'start of month')
        GROUP BY month
      `,
          )
          .all()
          .map((row) => [row.month, row]),
      );
      const monthly = [];
      const now = new Date();
      for (let offset = 11; offset >= 0; offset -= 1) {
        const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
        const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
        const row = monthlyRows.get(month);
        monthly.push({
          month,
          plays: Number(row?.plays) || 0,
          listeningSeconds: Number(row?.listening_seconds) || 0,
        });
      }
      const neglectedTracks = db
        .prepare(
          `
        SELECT id, title, artist, album, last_played_at, play_count
        FROM tracks
        WHERE import_status = 'accepted'
          AND (last_played_at IS NULL OR last_played_at < datetime('now', '-180 days'))
        ORDER BY CASE WHEN last_played_at IS NULL THEN 0 ELSE 1 END,
                 last_played_at ASC, added_at ASC
        LIMIT 50
      `,
        )
        .all()
        .map((row) => ({
          id: String(row.id),
          title: row.title || "Unknown Title",
          artist: row.artist || "Unknown Artist",
          album: row.album || "Unknown Album",
          lastPlayedAt: row.last_played_at ?? null,
          playCount: Number(row.play_count) || 0,
        }));
      const plays = Number(totals.plays) || 0;
      return {
        listeningSeconds: Number(totals.listening_seconds) || 0,
        plays,
        uniqueTracks: Number(totals.unique_tracks) || 0,
        discoveryRate: plays ? (Number(totals.discovery_plays) / plays) * 100 : 0,
        topArtists: top("artist"),
        topAlbums: top("album"),
        monthly,
        neglectedTracks,
      };
    },

    backfill_search_text: ({ dbPath }) => {
      const db = openDatabase(dbPath);
      const rows = db.prepare("SELECT id FROM tracks").all();
      const update = db.transaction(() => {
        for (const row of rows) refreshSearchText(db, row.id);
      });
      update();
      // The triggers already mirrored each update, but a full rebuild also
      // clears anything an older version left behind.
      rebuildSearchIndex(db);
      return rows.length;
    },

    set_watched_folder: ({ dbPath, folder, isEnabled }) =>
      libraryWatcher.setFolder({
        dbPath,
        folder: authorizedLibraryRoot(dbPath, folder),
        isEnabled,
      }),

    /** Catch up on files added while the watcher was not running. */
    scan_watched_folder: ({ dbPath, folder }) =>
      libraryWatcher.scanNow({ dbPath, folder: authorizedLibraryRoot(dbPath, folder) }),

    watched_folder_status: () => libraryWatcher.status(),

    /**
     * Track ids matching a query, ranked by the full-text index.
     *
     * null means the index has no opinion — the query held no searchable terms,
     * or the expression could not be evaluated. That is distinct from an empty
     * array, which means "searched, matched nothing", so the caller must not
     * collapse the two.
     */
    search_tracks: ({ dbPath, query, limit }) =>
      searchTrackIds(dbPath, String(query ?? ""), Number(limit) || 0),

    rebuild_search_index: ({ dbPath }) => {
      rebuildSearchIndex(openDatabase(dbPath));
      return { rebuilt: true };
    },
    backfill_cover_art: async ({ dbPath }) => {
      const db = openDatabase(dbPath);
      const rows = db
        .prepare(
          `
        SELECT id, source_path, musicbrainz_albumid, musicbrainz_releasegroupid FROM tracks
      `,
        )
        .all();
      const update = db.prepare(
        `UPDATE tracks SET
          cover_art_path = COALESCE(?, cover_art_path),
          cover_art_thumb_path = COALESCE(?, cover_art_thumb_path),
          musicbrainz_albumid = COALESCE(NULLIF(musicbrainz_albumid, ''), ?),
          musicbrainz_releasegroupid = COALESCE(NULLIF(musicbrainz_releasegroupid, ''), ?)
        WHERE id = ?`,
      );
      let count = 0;
      for (const row of rows) {
        const sourcePath = resolveTrackPath(dbPath, row.source_path);
        try {
          const metadata = await extractCoverMetadata(sourcePath, cacheDir);
          update.run(
            metadata.cached?.fullPath ?? null,
            metadata.cached?.thumbPath ?? null,
            metadata.musicbrainz_albumid,
            metadata.musicbrainz_releasegroupid,
            row.id,
          );
          if (metadata.cached) count += 1;
        } catch (error) {
          console.warn(`Failed to extract cover from ${sourcePath}:`, error);
        }
      }
      return count;
    },
    scan_technical_metadata: async ({ dbPath, limit }) => {
      const db = openDatabase(dbPath);
      const batchSize = Math.max(1, Math.min(200, Number(limit) || 25));
      const rows = db
        .prepare(
          `
        SELECT id, source_path FROM tracks
        WHERE sample_rate_hz IS NULL OR file_size_bytes IS NULL
        ORDER BY added_at DESC
        LIMIT ?
      `,
        )
        .all(batchSize);
      const update = db.prepare(`
        UPDATE tracks SET sample_rate_hz = ?, bit_depth = ?, file_size_bytes = ?
        WHERE id = ?
      `);
      let updated = 0;
      let failed = 0;
      // The renderer patches these fields by id instead of reloading the
      // whole library after every batch.
      const tracks = [];
      const record = (id, values) => {
        update.run(values.sample_rate_hz, values.bit_depth, values.file_size_bytes, id);
        tracks.push({ id: String(id), ...technicalTrackFields(values) });
      };
      for (const row of rows) {
        const sourcePath = resolveTrackPath(dbPath, row.source_path);
        try {
          const technical = await extractTechnicalMetadata(sourcePath);
          record(row.id, {
            sample_rate_hz: technical.sampleRateHz,
            bit_depth: technical.bitDepth,
            file_size_bytes: technical.fileSizeBytes,
          });
          updated += 1;
        } catch (error) {
          // Mark an unreadable file as scanned so it does not block future batches.
          record(row.id, { sample_rate_hz: 0, bit_depth: 0, file_size_bytes: 0 });
          failed += 1;
          console.warn(`Failed to extract technical metadata from ${sourcePath}:`, error);
        }
      }
      const remaining =
        db
          .prepare(
            `
        SELECT COUNT(*) AS count FROM tracks
        WHERE sample_rate_hz IS NULL OR file_size_bytes IS NULL
      `,
          )
          .get()?.count ?? 0;
      return { checked: rows.length, updated, failed, remaining, tracks };
    },
    cache_cover_art_from_file: ({ filePath }) =>
      cacheCoverFile(pathAccess.assertReadable(filePath, "image file"), cacheDir),
    cache_cover_art_from_bytes: ({ bytes }) => {
      const data = Buffer.from(bytes ?? []);
      if (data.length === 0 || data.length > 50 * 1024 * 1024) {
        throw new Error("Clipboard image is empty or too large");
      }
      return cacheCoverBytes(data, cacheDir);
    },
  };

  return {
    async invoke(command, args, sender) {
      if (typeof command !== "string" || !Object.hasOwn(commands, command)) {
        throw new Error(`Unsupported command: ${command}`);
      }
      const handler = commands[command];
      if (sender) lastSender = sender;
      // Never trust a renderer-supplied database location. The main-process
      // location is resolved lazily so commands that do not touch the
      // database keep working before one is configured.
      const { dbPath: _ignoredDbPath, ...commandArgs } =
        args && typeof args === "object" ? args : {};
      Object.defineProperty(commandArgs, "dbPath", { get: currentDbPath, enumerable: false });
      return handler(commandArgs, sender);
    },
    pathAccess,
    /** Schedule, folder and retention of automatic backups (main-process owned). */
    backups,
    /** Whether muro-file:// (and other read paths) may expose this file. */
    canReadPath: (filePath) => pathAccess.canRead(filePath),
    getDatabaseLocation: () => currentDbPath(),
    /** Close the old connection after the main process moved the database. */
    databaseLocationChanged(previousDbPath) {
      referencedPathCache.clear();
      if (previousDbPath && path.resolve(previousDbPath) !== currentDbPath()) {
        // The user already chose the previous library folder, so the new
        // database may adopt it when the renderer reloads with that setting.
        try {
          const previousRoot = getLibraryRoot(previousDbPath);
          if (previousRoot) pathAccess.grantDirectory(previousRoot);
        } catch {
          // An unreadable previous database simply grants nothing.
        }
        closeDatabase(previousDbPath);
      }
    },
    close() {
      libraryWatcher.close();
      playlistSync.close();
      castService.close();
      dlnaService.close();
      scrobbler.close();
      keyFinder.close();
      closeDatabases();
    },
  };
};
