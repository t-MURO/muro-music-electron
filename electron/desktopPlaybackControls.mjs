import { Menu, Tray, nativeImage } from "electron";

const PLAY_PAUSE = [
  "        ",
  "#   #  #",
  "##  #  #",
  "### #  #",
  "##  #  #",
  "#   #  #",
  "        ",
];
const NEXT = [
  "        ",
  "#    ## ",
  "##   ## ",
  "###  ## ",
  "#### ## ",
  "###  ## ",
  "##   ## ",
  "#    ## ",
];
const PREVIOUS = NEXT.map((row) => [...row].reverse().join(""));

const iconFromGlyph = (glyph) => {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4);
  for (const [y, row] of glyph.entries()) {
    for (const [x, pixel] of [...row].entries()) {
      if (pixel !== "#") continue;
      const start = ((y + 4) * size + x + 4) * 4;
      pixels.writeUInt32LE(0xff747474, start);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size });
};

const mediaControls = [
  { action: "previous", label: "Previous track", glyph: PREVIOUS },
  { action: "toggle", label: "Play / Pause", glyph: PLAY_PAUSE },
  { action: "next", label: "Next track", glyph: NEXT },
];

export const addTaskbarPlaybackButtons = (window, sendAction) => {
  if (process.platform !== "win32") return;
  window.setThumbarButtons(
    mediaControls.map(({ action, label, glyph }) => ({
      tooltip: label,
      icon: iconFromGlyph(glyph),
      click: () => sendAction(action),
    })),
  );
};

export const createPlaybackTray = ({
  icon,
  showWindow,
  showMiniPlayer,
  hideWindow,
  sendAction,
}) => {
  const size = process.platform === "darwin" ? 18 : 20;
  const tray = new Tray(icon.resize({ width: size, height: size }));
  tray.setToolTip("Muro Music");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Muro Music", click: showWindow },
      { label: "Open Mini Player", click: showMiniPlayer },
      { label: "Hide to Tray", click: hideWindow },
      { type: "separator" },
      ...mediaControls.map(({ action, label }) => ({ label, click: () => sendAction(action) })),
      { type: "separator" },
      { role: "quit" },
    ]),
  );
  // macOS opens the menu on click. Windows can also restore by double-clicking.
  tray.on("double-click", showWindow);
  return tray;
};
