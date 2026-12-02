export const MAIN_WINDOW_MIN_SIZE = { width: 960, height: 640 };
export const MINI_PLAYER_HEIGHT = 96;
export const MINI_PLAYER_WIDTH = { default: 380, min: 300, max: 720 };
const SCREEN_MARGIN = 24;

/** Bottom-right corner of the display's usable area. */
export const miniPlayerDefaultBounds = (workArea) => ({
  x: Math.round(workArea.x + workArea.width - MINI_PLAYER_WIDTH.default - SCREEN_MARGIN),
  y: Math.round(workArea.y + workArea.height - MINI_PLAYER_HEIGHT - SCREEN_MARGIN),
  width: MINI_PLAYER_WIDTH.default,
  height: MINI_PLAYER_HEIGHT,
});

const intersects = (bounds, area) =>
  bounds.x < area.x + area.width &&
  bounds.x + bounds.width > area.x &&
  bounds.y < area.y + area.height &&
  bounds.y + bounds.height > area.y;

/**
 * Where the mini player opens: where the user last left it this session, or
 * the bottom-right corner when that spot is no longer on any display.
 */
export const resolveMiniPlayerBounds = (lastBounds, workAreas, currentWorkArea) => {
  if (lastBounds && workAreas.some((area) => intersects(lastBounds, area))) {
    return {
      ...lastBounds,
      width: Math.min(MINI_PLAYER_WIDTH.max, Math.max(MINI_PLAYER_WIDTH.min, lastBounds.width)),
      height: MINI_PLAYER_HEIGHT,
    };
  }
  return miniPlayerDefaultBounds(currentWorkArea);
};

/**
 * Turns the main window into a small always-on-top player and back. Playback
 * keeps running in the same renderer, so nothing has to be synchronized
 * between windows.
 */
export const createMiniPlayerController = ({ window, screen, onChange = () => undefined }) => {
  let restore = null;
  let lastMiniBounds = null;

  const enter = () => {
    if (restore || window.isDestroyed()) return true;
    restore = {
      bounds: window.getNormalBounds(),
      maximized: window.isMaximized(),
      fullScreen: window.isFullScreen(),
      minimumSize: window.getMinimumSize(),
      maximumSize: window.getMaximumSize(),
    };
    if (restore.fullScreen) window.setFullScreen(false);
    if (restore.maximized) window.unmaximize();
    const workAreas = screen.getAllDisplays().map((display) => display.workArea);
    const currentWorkArea = screen.getDisplayMatching(restore.bounds).workArea;
    window.setMinimumSize(MINI_PLAYER_WIDTH.min, MINI_PLAYER_HEIGHT);
    // On Windows, applying the maximum first can make setBounds undershoot the target height.
    window.setBounds(resolveMiniPlayerBounds(lastMiniBounds, workAreas, currentWorkArea));
    window.setMaximumSize(MINI_PLAYER_WIDTH.max, MINI_PLAYER_HEIGHT);
    window.setAlwaysOnTop(true, "floating");
    onChange(true);
    return true;
  };

  const exit = () => {
    if (!restore || window.isDestroyed()) return false;
    const previous = restore;
    restore = null;
    lastMiniBounds = window.getBounds();
    window.setAlwaysOnTop(false);
    window.setMaximumSize(...previous.maximumSize);
    window.setMinimumSize(...previous.minimumSize);
    window.setBounds(previous.bounds);
    if (previous.maximized) window.maximize();
    if (previous.fullScreen) window.setFullScreen(true);
    onChange(false);
    return false;
  };

  return { enter, exit, isActive: () => restore !== null };
};
