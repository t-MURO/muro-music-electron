export type LyricLine = { time: number; text: string };

const TIMESTAMP = /\[(\d+):(\d+(?:\.\d+)?)\]/g;
const OFFSET_TAG = /^\s*\[offset:\s*([+-]?\d+)\s*\]/im;

/**
 * Parses LRC text into lines sorted by time in seconds. A line with several
 * timestamps (a repeated chorus) produces one entry per timestamp, and the
 * optional `[offset:±ms]` tag shifts every line.
 */
export const parseLrc = (lrc: string): LyricLine[] => {
  const offsetSeconds = Number(lrc.match(OFFSET_TAG)?.[1] ?? 0) / 1_000;
  const lines: LyricLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(TIMESTAMP)];
    if (stamps.length === 0) continue;
    const text = raw.replace(TIMESTAMP, "").trim();
    for (const stamp of stamps) {
      // A positive LRC offset shows lines earlier.
      const time = Number(stamp[1]) * 60 + Number(stamp[2]) - offsetSeconds;
      lines.push({ time: Math.max(0, time), text });
    }
  }
  return lines.sort((left, right) => left.time - right.time);
};

/** Index of the line being sung at `position`, or -1 before the first line. */
export const activeLyricIndex = (lines: LyricLine[], position: number) => {
  let low = 0;
  let high = lines.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (lines[middle].time <= position) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
};
