import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeDatabases, openDatabase } from "../electron/database.mjs";
import { createLyricsService, lyricsFromTags } from "../electron/lyrics.mjs";
import { activeLyricIndex, parseLrc } from "../src/lib/lyrics.ts";

// --- LRC parsing ---------------------------------------------------------------
{
  const lines = parseLrc(
    [
      "[ar:Someone]",
      "[00:12.50] Second",
      "[00:03.00][01:00.25] Chorus",
      "[00:20.00]",
      "no stamp",
    ].join("\n"),
  );
  assert.deepEqual(lines, [
    { time: 3, text: "Chorus" },
    { time: 12.5, text: "Second" },
    { time: 20, text: "" },
    { time: 60.25, text: "Chorus" },
  ]);
  // A positive offset shows lines earlier.
  assert.deepEqual(parseLrc("[offset:+500]\n[00:10.00] Line"), [{ time: 9.5, text: "Line" }]);

  assert.equal(activeLyricIndex(lines, 0), -1);
  assert.equal(activeLyricIndex(lines, 3), 0);
  assert.equal(activeLyricIndex(lines, 15), 1);
  assert.equal(activeLyricIndex(lines, 600), 3);
  assert.equal(activeLyricIndex([], 10), -1);
}

// --- Embedded tags -----------------------------------------------------------
{
  assert.equal(lyricsFromTags([]), null);
  assert.deepEqual(lyricsFromTags([{ text: "Plain line\nAnother" }]), {
    synced: null,
    plain: "Plain line\nAnother",
    instrumental: false,
  });
  // LRC text stored in the plain lyrics field counts as synced.
  assert.equal(lyricsFromTags([{ text: "[00:01.00] Hi" }]).synced, "[00:01.00] Hi");
  // ID3 SYLT in milliseconds becomes LRC.
  assert.equal(
    lyricsFromTags([
      {
        timeStampFormat: 2,
        syncText: [
          { timestamp: 1_500, text: "One" },
          { timestamp: 62_340, text: "Two" },
        ],
      },
    ]).synced,
    "[00:01.50] One\n[01:02.34] Two",
  );
  // MPEG-frame timestamps cannot be converted and are ignored.
  assert.equal(
    lyricsFromTags([{ timeStampFormat: 1, syncText: [{ timestamp: 10, text: "x" }] }]),
    null,
  );
}

// --- Lookup and cache ----------------------------------------------------------
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "muro-lyrics-smoke-"));
const db = openDatabase(path.join(directory, "library.db"));
const insertTrack = db.prepare(`
  INSERT INTO tracks(
    id, title, artist, album, filename, source_path, import_status,
    duration_seconds, bitrate_kbps, added_at, updated_at
  ) VALUES (?, ?, 'Artist', 'Album', ?, ?, 'accepted', 200.4, 320, 1, 1)
`);
for (const id of ["synced", "missing", "busy", "embedded", "offline", "down"]) {
  insertTrack.run(id, `Title ${id}`, `${id}.mp3`, path.join(directory, `${id}.mp3`));
}

let clock = 1_800_000_000_000;
const requests = [];
const responses = new Map();
const json = (status, body) => new Response(JSON.stringify(body), { status });
const service = createLyricsService({
  now: () => clock,
  readEmbeddedLyrics: async (sourcePath) =>
    sourcePath.endsWith("embedded.mp3")
      ? { synced: null, plain: "From the file", instrumental: false }
      : null,
  fetchImpl: async (url) => {
    const parsed = new URL(url);
    requests.push(`${parsed.pathname} ${parsed.searchParams.get("track_name")}`);
    const handler = responses.get(`${parsed.pathname} ${parsed.searchParams.get("track_name")}`);
    if (!handler) return json(404, { message: "Failed to find specified track" });
    return handler(parsed);
  },
});

// An exact match is returned and cached.
responses.set("/api/get Title synced", (url) => {
  assert.equal(url.searchParams.get("artist_name"), "Artist");
  assert.equal(url.searchParams.get("album_name"), "Album");
  assert.equal(url.searchParams.get("duration"), "200");
  return json(200, { syncedLyrics: "[00:01.00] Hello", plainLyrics: "Hello", instrumental: false });
});
assert.deepEqual(await service.loadTrackLyrics(db, { trackId: "synced" }), {
  source: "lrclib",
  synced: "[00:01.00] Hello",
  plain: "Hello",
  instrumental: false,
});
requests.length = 0;
assert.equal((await service.loadTrackLyrics(db, { trackId: "synced" })).source, "lrclib");
assert.deepEqual(requests, [], "cached lyrics need no request");

// A local file wins even after an online match has been cached, and edits
// take effect the next time the track's lyrics are requested.
const sidecarPath = path.join(directory, "synced.lrc");
fs.writeFileSync(sidecarPath, "\uFEFF[offset:+500]\n[00:04.25] Local line", "utf8");
const local = await service.loadTrackLyrics(db, { trackId: "synced", allowOnline: false });
assert.equal(local.source, "sidecar");
assert.deepEqual(parseLrc(local.synced), [{ time: 3.75, text: "Local line" }]);
fs.writeFileSync(sidecarPath, "\uFEFF[00:02.00] Edited line", "utf16le");
assert.equal((await service.loadTrackLyrics(db, { trackId: "synced" })).synced, "[00:02.00] Edited line");
fs.writeFileSync(sidecarPath, Buffer.alloc(512 * 1024 + 1));
assert.equal((await service.loadTrackLyrics(db, { trackId: "synced" })).source, "lrclib");
fs.unlinkSync(sidecarPath);
assert.deepEqual(requests, []);

// Edited tags change the identity and trigger a new lookup.
db.prepare("UPDATE tracks SET title = 'Renamed' WHERE id = 'synced'").run();
assert.equal(await service.loadTrackLyrics(db, { trackId: "synced" }), null);
assert.deepEqual(requests, ["/api/get Renamed", "/api/search Renamed"]);

// 404 followed by an empty search is "not found" and remembered for 7 days.
requests.length = 0;
responses.set("/api/search Title missing", () => json(200, []));
assert.equal(await service.loadTrackLyrics(db, { trackId: "missing" }), null);
assert.deepEqual(requests, ["/api/get Title missing", "/api/search Title missing"]);
requests.length = 0;
assert.equal(await service.loadTrackLyrics(db, { trackId: "missing" }), null);
assert.deepEqual(requests, [], "a recent miss is not looked up again");
clock += 7 * 24 * 60 * 60 * 1_000 + 1;
responses.set("/api/search Title missing", () =>
  json(200, [{ plainLyrics: "Found later" }, { syncedLyrics: "[00:02.00] Synced later" }]),
);
assert.equal(
  (await service.loadTrackLyrics(db, { trackId: "missing" })).synced,
  "[00:02.00] Synced later",
  "an expired miss is retried and prefers synced results",
);

// LRCLIB's search answers 503 for many queries without a match.
responses.set("/api/search Title busy", () =>
  json(503, { name: "ServerOverloaded", statusCode: 503 }),
);
assert.equal(await service.loadTrackLyrics(db, { trackId: "busy" }), null);

// Embedded lyrics win and never contact LRCLIB.
requests.length = 0;
assert.deepEqual(await service.loadTrackLyrics(db, { trackId: "embedded" }), {
  source: "embedded",
  synced: null,
  plain: "From the file",
  instrumental: false,
});
assert.deepEqual(requests, []);

// Without online lookups nothing is requested or cached.
assert.equal(await service.loadTrackLyrics(db, { trackId: "offline", allowOnline: false }), null);
assert.deepEqual(requests, []);
assert.equal(
  db.prepare("SELECT COUNT(*) AS count FROM lyrics_cache WHERE track_id = 'offline'").get().count,
  0,
);

// An unreachable LRCLIB is an error, not a cached miss.
responses.set("/api/get Title down", () => {
  throw new TypeError("fetch failed");
});
await assert.rejects(
  service.loadTrackLyrics(db, { trackId: "down" }),
  /LRCLIB is temporarily unreachable/,
);
assert.equal(
  db.prepare("SELECT COUNT(*) AS count FROM lyrics_cache WHERE track_id = 'down'").get().count,
  0,
);

// Removing a track removes its cached lyrics.
db.prepare("DELETE FROM tracks WHERE id = 'embedded'").run();
assert.equal(
  db.prepare("SELECT COUNT(*) AS count FROM lyrics_cache WHERE track_id = 'embedded'").get().count,
  0,
);

await assert.rejects(service.loadTrackLyrics(db, { trackId: "nope" }), /not found/);

closeDatabases();
fs.rmSync(directory, { recursive: true, force: true });
console.log("Lyrics smoke test passed.");
