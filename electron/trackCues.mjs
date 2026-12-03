export const MAX_CUE_POINTS = 8;
export const MAX_SAVED_LOOPS = 4;
export const MIN_LOOP_SECONDS = 1;
const MAX_TRACK_SECONDS = 7 * 24 * 3600;

export const validateTrackCues = (input, durationSeconds = MAX_TRACK_SECONDS) => {
  const invalid = () => new Error("Invalid track cues");
  if (!input || typeof input !== "object") throw invalid();
  const { points, loops, mixInSec, introEndSec, outroStartSec } = input;
  const duration =
    durationSeconds > 0 ? Math.min(durationSeconds, MAX_TRACK_SECONDS) : MAX_TRACK_SECONDS;
  const isPosition = (value) => Number.isFinite(value) && value >= 0 && value <= duration;
  if (
    !Array.isArray(points) ||
    points.length > MAX_CUE_POINTS ||
    points.some((point) => !isPosition(point)) ||
    new Set(points).size !== points.length ||
    !Array.isArray(loops) ||
    loops.length > MAX_SAVED_LOOPS ||
    loops.some(
      (loop) =>
        !isPosition(loop?.startSec) ||
        !isPosition(loop?.endSec) ||
        loop.endSec - loop.startSec < MIN_LOOP_SECONDS,
    ) ||
    (mixInSec !== null && !points.includes(mixInSec)) ||
    (introEndSec !== null && !isPosition(introEndSec)) ||
    (outroStartSec !== null && !isPosition(outroStartSec)) ||
    (introEndSec !== null && outroStartSec !== null && introEndSec > outroStartSec)
  ) {
    throw invalid();
  }
  return {
    points: [...points],
    loops: loops.map(({ startSec, endSec }) => ({ startSec, endSec })),
    mixInSec,
    introEndSec,
    outroStartSec,
  };
};

export const parseTrackCues = (json) => {
  if (typeof json !== "string" || json.length > 4096) return undefined;
  try {
    return validateTrackCues(JSON.parse(json));
  } catch {
    return undefined;
  }
};
