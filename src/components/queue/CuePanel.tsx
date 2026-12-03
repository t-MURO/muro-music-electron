import { useState } from "react";
import { invoke } from "@muro/desktop/runtime";
import {
  MAX_CUE_POINTS,
  MAX_SAVED_LOOPS,
  MIN_LOOP_SECONDS,
  type SavedLoop,
  type TrackCues,
} from "../../../electron/trackCues.mjs";
import { t } from "../../i18n";
import { notify, useLibraryStore, usePlaybackStore, useSleepTimerStore } from "../../stores";
import { selectRemoteOutputActive, useRemoteOutputStore } from "../../stores/remoteOutputStore";
import type { Track } from "../../types";
import { playbackSetLoop } from "../../utils/playbackApi";

const EMPTY_CUES: TrackCues = {
  points: [],
  loops: [],
  mixInSec: null,
  introEndSec: null,
  outroStartSec: null,
};

const button =
  "rounded-[var(--radius-sm)] border border-[var(--color-border)] px-2 py-1 text-[11px] hover:bg-[var(--color-bg-hover)] aria-pressed:border-[var(--color-accent)] aria-pressed:text-[var(--color-accent)] disabled:opacity-40";

const formatPosition = (seconds: number) => {
  const centiseconds = Math.round(seconds * 100);
  return `${Math.floor(centiseconds / 6000)}:${((centiseconds % 6000) / 100).toFixed(2).padStart(5, "0")}`;
};

const sameLoop = (a: SavedLoop | null, b: SavedLoop) =>
  a?.startSec === b.startSec && a.endSec === b.endSec;

export const CuePanel = ({
  track,
  currentPosition,
  onSeek,
}: {
  track: Track;
  currentPosition: number;
  onSeek: (seconds: number) => void;
}) => {
  const [loopStart, setLoopStart] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const activeLoop = usePlaybackStore((state) => state.activeLoop);
  const liveDuration = usePlaybackStore((state) => state.duration);
  const remote = useRemoteOutputStore(selectRemoteOutputActive);
  const stopAfter = useSleepTimerStore((state) => state.stopAfterCurrent);
  const cues = track.djCues ?? EMPTY_CUES;
  const duration = Math.min(track.durationSeconds || Infinity, liveDuration || Infinity);
  const position = Math.floor(Math.max(0, Math.min(currentPosition, duration)) * 1000) / 1000;
  const trackLoop = activeLoop?.trackId === track.id ? activeLoop : null;

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      notify.error(
        t("cues.error", { reason: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const save = async (changes: Partial<TrackCues>) => {
    const saved = await invoke<TrackCues>("update_track_cues", {
      trackId: track.id,
      cues: { ...cues, ...changes },
    });
    useLibraryStore.getState().updateTrack(track.id, { djCues: saved });
  };

  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 text-xs" data-cue-panel>
      <p className="truncate font-medium" title={track.title}>
        {track.title}
      </p>
      <section className="space-y-2" aria-label={t("cues.points")}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-semibold">{t("cues.points")}</h3>
          <button
            type="button"
            className={button}
            data-cue-add
            disabled={
              busy || cues.points.length >= MAX_CUE_POINTS || cues.points.includes(position)
            }
            onClick={() => void run(() => save({ points: [...cues.points, position] }))}
          >
            {t("cues.add")}
          </button>
        </div>
        {cues.points.map((point, index) => (
          <div className="flex flex-wrap items-center gap-1.5" key={point}>
            <button type="button" className={button} onClick={() => onSeek(point)}>
              {t("cues.point", { number: String(index + 1), time: formatPosition(point) })}
            </button>
            <button
              type="button"
              className={button}
              disabled={busy}
              aria-pressed={cues.mixInSec === point}
              onClick={() =>
                void run(() => save({ mixInSec: cues.mixInSec === point ? null : point }))
              }
            >
              {t("cues.mixIn")}
            </button>
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() =>
                void run(() =>
                  save({
                    points: cues.points.filter((value) => value !== point),
                    mixInSec: cues.mixInSec === point ? null : cues.mixInSec,
                  }),
                )
              }
            >
              {t("cues.remove")}
            </button>
          </div>
        ))}
      </section>
      <section className="space-y-2" aria-label={t("cues.loops")}>
        <h3 className="font-semibold">{t("cues.loops")}</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={button}
            disabled={busy || cues.loops.length >= MAX_SAVED_LOOPS}
            onClick={() => setLoopStart(position)}
          >
            {t("cues.setLoopStart")}
          </button>
          {loopStart !== null && (
            <button
              type="button"
              className={button}
              disabled={
                busy ||
                position - loopStart < MIN_LOOP_SECONDS ||
                cues.loops.length >= MAX_SAVED_LOOPS
              }
              onClick={() =>
                void run(async () => {
                  await save({ loops: [...cues.loops, { startSec: loopStart, endSec: position }] });
                  setLoopStart(null);
                })
              }
            >
              {t("cues.saveLoop", { time: formatPosition(loopStart) })}
            </button>
          )}
        </div>
        {(remote || stopAfter) && (
          <p className="text-[var(--color-text-muted)]">
            {t(remote ? "cues.localOnly" : "cues.stopAfter")}
          </p>
        )}
        {cues.loops.map((loop, index) => {
          const running = sameLoop(trackLoop, loop);
          return (
            <div className="flex flex-wrap items-center gap-1.5" key={index}>
              <button
                type="button"
                className={button}
                disabled={busy || remote || stopAfter}
                data-cue-loop
                aria-pressed={running}
                onClick={() =>
                  void run(() => playbackSetLoop(running ? null : { ...loop, trackId: track.id }))
                }
              >
                {t(running ? "cues.stopLoop" : "cues.startLoop", {
                  start: formatPosition(loop.startSec),
                  end: formatPosition(loop.endSec),
                })}
              </button>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await save({ loops: cues.loops.filter((_, loopIndex) => loopIndex !== index) });
                    if (running) await playbackSetLoop(null);
                  })
                }
              >
                {t("cues.remove")}
              </button>
            </div>
          );
        })}
      </section>
      <section className="space-y-2" aria-label={t("cues.markers")}>
        <h3 className="font-semibold">{t("cues.markers")}</h3>
        {(["introEndSec", "outroStartSec"] as const).map((field) => {
          const value = cues[field];
          const isIntro = field === "introEndSec";
          return (
            <div className="flex flex-wrap items-center gap-1.5" key={field}>
              <span>{t(isIntro ? "cues.introEnd" : "cues.outroStart")}</span>
              {value !== null && (
                <button type="button" className={button} onClick={() => onSeek(value)}>
                  {formatPosition(value)}
                </button>
              )}
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => void run(() => save({ [field]: position }))}
              >
                {t("cues.setHere")}
              </button>
              {value !== null && (
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() => void run(() => save({ [field]: null }))}
                >
                  {t("cues.remove")}
                </button>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
};
