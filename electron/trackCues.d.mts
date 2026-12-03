export type SavedLoop = { startSec: number; endSec: number };

export type TrackCues = {
  points: number[];
  loops: SavedLoop[];
  mixInSec: number | null;
  introEndSec: number | null;
  outroStartSec: number | null;
};

export const MAX_CUE_POINTS: number;
export const MAX_SAVED_LOOPS: number;
export const MIN_LOOP_SECONDS: number;
export function parseTrackCues(json: unknown): TrackCues | undefined;
