import assert from "node:assert/strict";
import {
  MAIN_WINDOW_MIN_SIZE,
  MINI_PLAYER_HEIGHT,
  MINI_PLAYER_WIDTH,
  createMiniPlayerController,
  miniPlayerDefaultBounds,
  resolveMiniPlayerBounds,
} from "../electron/miniPlayer.mjs";

const primary = { x: 0, y: 25, width: 1440, height: 875 };
const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };

// --- Placement ---------------------------------------------------------------
{
  assert.deepEqual(miniPlayerDefaultBounds(primary), {
    x: 1440 - MINI_PLAYER_WIDTH.default - 24,
    y: 25 + 875 - MINI_PLAYER_HEIGHT - 24,
    width: MINI_PLAYER_WIDTH.default,
    height: MINI_PLAYER_HEIGHT,
  });
  // The last position is reused while it is on a display, with a clamped size.
  assert.deepEqual(
    resolveMiniPlayerBounds(
      { x: 1600, y: 40, width: 2000, height: 300 },
      [primary, secondary],
      primary,
    ),
    { x: 1600, y: 40, width: MINI_PLAYER_WIDTH.max, height: MINI_PLAYER_HEIGHT },
  );
  // A position on a disconnected display falls back to the corner.
  assert.deepEqual(
    resolveMiniPlayerBounds({ x: 1600, y: 40, width: 380, height: 96 }, [primary], primary),
    miniPlayerDefaultBounds(primary),
  );
  assert.deepEqual(
    resolveMiniPlayerBounds(null, [primary], primary),
    miniPlayerDefaultBounds(primary),
  );
}

// --- Window state round trip -------------------------------------------------
const createFakeWindow = ({ maximized = false, fullScreen = false } = {}) => {
  const state = {
    bounds: { x: 100, y: 80, width: 1200, height: 800 },
    maximized,
    fullScreen,
    alwaysOnTop: false,
    minimumSize: [MAIN_WINDOW_MIN_SIZE.width, MAIN_WINDOW_MIN_SIZE.height],
    maximumSize: [0, 0],
    destroyed: false,
  };
  return {
    state,
    isDestroyed: () => state.destroyed,
    getNormalBounds: () => ({ ...state.bounds }),
    getBounds: () => ({ ...state.bounds }),
    setBounds: (bounds) => {
      state.bounds = { ...bounds };
    },
    isMaximized: () => state.maximized,
    maximize: () => {
      state.maximized = true;
    },
    unmaximize: () => {
      state.maximized = false;
    },
    isFullScreen: () => state.fullScreen,
    setFullScreen: (value) => {
      state.fullScreen = value;
    },
    setAlwaysOnTop: (value) => {
      state.alwaysOnTop = value;
    },
    getMinimumSize: () => [...state.minimumSize],
    getMaximumSize: () => [...state.maximumSize],
    setMinimumSize: (width, height) => {
      state.minimumSize = [width, height];
    },
    setMaximumSize: (width, height) => {
      state.maximumSize = [width, height];
    },
  };
};
const screen = {
  getAllDisplays: () => [{ workArea: primary }, { workArea: secondary }],
  getDisplayMatching: () => ({ workArea: primary }),
};

{
  const window = createFakeWindow({ maximized: true });
  const changes = [];
  const controller = createMiniPlayerController({
    window,
    screen,
    onChange: (active) => changes.push(active),
  });

  assert.equal(controller.exit(), false, "exiting while inactive is a no-op");
  assert.deepEqual(changes, []);

  assert.equal(controller.enter(), true);
  assert.equal(controller.isActive(), true);
  assert.equal(window.state.maximized, false);
  assert.equal(window.state.alwaysOnTop, true);
  assert.deepEqual(window.state.bounds, miniPlayerDefaultBounds(primary));
  assert.deepEqual(window.state.minimumSize, [MINI_PLAYER_WIDTH.min, MINI_PLAYER_HEIGHT]);
  assert.deepEqual(window.state.maximumSize, [MINI_PLAYER_WIDTH.max, MINI_PLAYER_HEIGHT]);
  assert.equal(controller.enter(), true, "entering twice keeps the first restore point");

  // The user moves the mini player before returning to the full window.
  window.state.bounds = { x: 1700, y: 200, width: 420, height: MINI_PLAYER_HEIGHT };
  assert.equal(controller.exit(), false);
  assert.equal(controller.isActive(), false);
  assert.equal(window.state.alwaysOnTop, false);
  assert.equal(window.state.maximized, true);
  assert.deepEqual(window.state.bounds, { x: 100, y: 80, width: 1200, height: 800 });
  assert.deepEqual(window.state.minimumSize, [
    MAIN_WINDOW_MIN_SIZE.width,
    MAIN_WINDOW_MIN_SIZE.height,
  ]);
  assert.deepEqual(window.state.maximumSize, [0, 0]);

  // The next mini player opens where it was left.
  window.state.maximized = false;
  controller.enter();
  assert.deepEqual(window.state.bounds, {
    x: 1700,
    y: 200,
    width: 420,
    height: MINI_PLAYER_HEIGHT,
  });
  assert.deepEqual(changes, [true, false, true]);
}

{
  const window = createFakeWindow({ fullScreen: true });
  const controller = createMiniPlayerController({ window, screen });
  controller.enter();
  assert.equal(window.state.fullScreen, false);
  controller.exit();
  assert.equal(window.state.fullScreen, true);

  window.state.destroyed = true;
  assert.equal(controller.enter(), true, "a destroyed window is left alone");
  assert.equal(controller.isActive(), false);
}

console.log("Mini player smoke test passed.");
