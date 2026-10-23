import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Loader2, Music2 } from "lucide-react";
import { convertFileSrc } from "@muro/desktop/runtime";
import { t } from "../../i18n";
import type { CurrentTrack } from "../../hooks";
import { useSettingsStore } from "../../stores/settingsStore";
import { activeLyricIndex, parseLrc } from "../../lib/lyrics";
import { loadTrackLyrics, type TrackLyrics } from "../../utils/lyricsApi";

type LyricsViewProps = {
  currentTrack: CurrentTrack | null;
  currentPosition: number;
  expanded: boolean;
  onSeek: (seconds: number) => void;
};

type LoadState =
  { status: "loading" } | { status: "error" } | { status: "done"; lyrics: TrackLyrics | null };

type LoadResult = { requestKey: string } & LoadState;

// Lines light up slightly early so the highlight does not trail the singer.
const HIGHLIGHT_LEAD_SECONDS = 0.15;

export const LyricsView = ({
  currentTrack,
  currentPosition,
  expanded,
  onSeek,
}: LyricsViewProps) => {
  const allowOnline = useSettingsStore((s) => s.lyricsOnlineLookup);
  const [result, setResult] = useState<LoadResult | null>(null);
  const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const trackId = currentTrack?.id;
  // Edited tags change the lyrics identity, so they trigger a fresh lookup.
  const trackKey = currentTrack
    ? [currentTrack.id, currentTrack.title, currentTrack.artist, currentTrack.album].join("\u0000")
    : null;

  const requestKey = trackKey ? `${trackKey}\u0000${allowOnline}` : null;
  // A result for an older request reads as still loading.
  const state: LoadState =
    result && result.requestKey === requestKey ? result : { status: "loading" };

  useEffect(() => {
    if (!trackId || !requestKey) return;
    let cancelled = false;
    loadTrackLyrics(trackId, allowOnline)
      .then((lyrics) => {
        if (!cancelled) setResult({ requestKey, status: "done", lyrics });
      })
      .catch(() => {
        if (!cancelled) setResult({ requestKey, status: "error" });
      });
    return () => {
      cancelled = true;
    };
    // requestKey covers the track, its lookup fields, and the online setting.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey]);

  const lyrics = state.status === "done" ? state.lyrics : null;
  const lines = useMemo(() => (lyrics?.synced ? parseLrc(lyrics.synced) : []), [lyrics]);
  const activeIndex = activeLyricIndex(lines, currentPosition + HIGHLIGHT_LEAD_SECONDS);

  useEffect(() => {
    if (activeIndex < 0) return;
    lineRefs.current[activeIndex]?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeIndex, expanded]);

  const textSize = expanded ? "text-2xl leading-snug" : "text-sm leading-relaxed";

  const renderBody = () => {
    if (!currentTrack) return <LyricsMessage>{t("lyrics.empty")}</LyricsMessage>;
    if (state.status === "loading") {
      return (
        <LyricsMessage>
          <Loader2 className="h-4 w-4 animate-spin" /> {t("lyrics.loading")}
        </LyricsMessage>
      );
    }
    if (state.status === "error") return <LyricsMessage>{t("lyrics.error")}</LyricsMessage>;
    if (!lyrics) {
      return <LyricsMessage>{t(allowOnline ? "lyrics.notFound" : "lyrics.offline")}</LyricsMessage>;
    }
    if (lyrics.instrumental && !lyrics.synced && !lyrics.plain) {
      return <LyricsMessage>{t("lyrics.instrumental")}</LyricsMessage>;
    }
    const sourceLabel = (
      <p className="px-2 pb-4 text-[10px] text-[var(--color-text-muted)]">
        {t(lyrics.source === "embedded" ? "lyrics.source.embedded" : "lyrics.source.lrclib")}
      </p>
    );
    if (lines.length > 0) {
      return (
        <>
          <div className="flex flex-col gap-1 py-[40%]" data-lyrics-synced>
            {lines.map((line, index) => (
              <button
                key={`${line.time}-${index}`}
                ref={(element) => {
                  lineRefs.current[index] = element;
                }}
                type="button"
                onClick={() => onSeek(line.time)}
                aria-current={index === activeIndex || undefined}
                className={`rounded-[var(--radius-sm)] px-2 py-1 text-left font-semibold transition-colors ${textSize} ${
                  index === activeIndex
                    ? "text-[var(--color-text-primary)]"
                    : index < activeIndex
                      ? "text-[var(--color-text-muted)] opacity-60 hover:opacity-100"
                      : "text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                }`}
              >
                {line.text || "♪"}
              </button>
            ))}
          </div>
          {sourceLabel}
        </>
      );
    }
    return (
      <>
        <p
          className={`whitespace-pre-line px-2 py-4 text-[var(--color-text-secondary)] ${textSize}`}
          data-lyrics-plain
        >
          {lyrics.plain}
        </p>
        {sourceLabel}
      </>
    );
  };

  if (expanded) {
    const coverPath = currentTrack?.coverArtPath || currentTrack?.coverArtThumbPath;
    return (
      <div className="flex min-h-0 flex-1 gap-8 p-8">
        <div className="flex w-[40%] shrink-0 flex-col justify-center">
          <div className="aspect-square w-full overflow-hidden rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-bg-tertiary)]">
            {coverPath ? (
              <img src={convertFileSrc(coverPath)} alt="" className="h-full w-full object-cover" />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-[var(--color-text-muted)]">
                <Music2 className="h-10 w-10" />
              </div>
            )}
          </div>
          {currentTrack && (
            <div className="mt-4">
              <div className="truncate text-lg font-semibold text-[var(--color-text-primary)]">
                {currentTrack.title}
              </div>
              <div className="truncate text-sm text-[var(--color-text-muted)]">
                {currentTrack.artist}
              </div>
            </div>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{renderBody()}</div>
      </div>
    );
  }

  return <div className="min-h-0 flex-1 overflow-y-auto px-2">{renderBody()}</div>;
};

const LyricsMessage = ({ children }: { children: ReactNode }) => (
  <div className="flex h-full items-center justify-center gap-2 p-6 text-center text-xs text-[var(--color-text-muted)]">
    {children}
  </div>
);
