import { type PointerEvent } from "react";
import { Maximize2, Music2, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { convertFileSrc } from "@muro/desktop/runtime";
import { t } from "../../i18n";
import { usePlaybackStore } from "../../stores";

type MiniPlayerProps = {
  onTogglePlay: () => void;
  onSkipPrevious: () => void;
  onSkipNext: () => void;
  onSeek: (seconds: number) => void;
  onExit: () => void;
};

const buttonClass =
  "window-no-drag flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)]";

/**
 * Compact always-on-top layout the main window switches to. The whole surface
 * drags the window; only the controls opt out.
 */
export const MiniPlayer = ({
  onTogglePlay,
  onSkipPrevious,
  onSkipNext,
  onSeek,
  onExit,
}: MiniPlayerProps) => {
  const isPlaying = usePlaybackStore((state) => state.isPlaying);
  const currentPosition = usePlaybackStore((state) => state.currentPosition);
  const duration = usePlaybackStore((state) => state.duration);
  const currentTrack = usePlaybackStore((state) => state.currentTrack);
  const coverPath = currentTrack?.coverArtThumbPath || currentTrack?.coverArtPath;
  const progress =
    duration > 0 ? Math.min(100, Math.max(0, (currentPosition / duration) * 100)) : 0;

  const handleSeek = (event: PointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const fraction = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
    onSeek(fraction * duration);
  };

  return (
    <div
      className="window-drag-region fixed inset-0 z-[60] flex items-center gap-3 overflow-hidden bg-[var(--color-bg-secondary)] px-4 text-[var(--color-text-primary)]"
      data-mini-player
    >
      <div className="h-16 w-16 shrink-0 overflow-hidden rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg-tertiary)]">
        {coverPath ? (
          <img src={convertFileSrc(coverPath)} alt="" className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-[var(--color-text-muted)]">
            <Music2 className="h-5 w-5" />
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-semibold" data-mini-player-title>
          {currentTrack?.title ?? t("player.empty.title")}
        </p>
        <p className="mt-0.5 truncate text-[11px] text-[var(--color-text-muted)]">
          {currentTrack?.artist ?? ""}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          className={buttonClass}
          onClick={onSkipPrevious}
          title={t("player.previous")}
          aria-label={t("player.previous")}
          type="button"
        >
          <SkipBack className="h-4 w-4" />
        </button>
        <button
          className="window-no-drag flex h-9 w-9 items-center justify-center rounded-full border border-[var(--color-accent)] text-[var(--color-text-primary)] hover:bg-[var(--color-accent-light)]"
          onClick={onTogglePlay}
          title={t(isPlaying ? "player.pause" : "player.play")}
          aria-label={t(isPlaying ? "player.pause" : "player.play")}
          data-mini-player-toggle
          type="button"
        >
          {isPlaying ? (
            <Pause className="h-4 w-4" fill="currentColor" />
          ) : (
            <Play className="ml-0.5 h-4 w-4" fill="currentColor" />
          )}
        </button>
        <button
          className={buttonClass}
          onClick={onSkipNext}
          title={t("player.next")}
          aria-label={t("player.next")}
          type="button"
        >
          <SkipForward className="h-4 w-4" />
        </button>
      </div>
      <button
        className={`${buttonClass} self-start`}
        onClick={onExit}
        title={t("player.miniPlayer.exit")}
        aria-label={t("player.miniPlayer.exit")}
        data-mini-player-exit
        type="button"
      >
        <Maximize2 className="h-3.5 w-3.5" />
      </button>
      <div
        className="window-no-drag absolute inset-x-0 bottom-0 h-2 cursor-pointer"
        onPointerDown={handleSeek}
        role="slider"
        aria-label={t("player.miniPlayer.position")}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(currentPosition)}
      >
        <div className="absolute inset-x-0 bottom-0 h-[3px] bg-[var(--color-border)]">
          <div className="h-full bg-[var(--color-accent)]" style={{ width: `${progress}%` }} />
        </div>
      </div>
    </div>
  );
};
