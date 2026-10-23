import { invoke } from "@muro/desktop/runtime";

export type TrackLyrics = {
  source: "embedded" | "lrclib";
  synced: string | null;
  plain: string | null;
  instrumental: boolean;
};

export const loadTrackLyrics = (trackId: string, allowOnline: boolean) =>
  invoke<TrackLyrics | null>("load_track_lyrics", { trackId, allowOnline });
