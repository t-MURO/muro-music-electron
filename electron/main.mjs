import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  protocol,
  safeStorage,
  screen,
  shell,
} from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBackend } from "./backend.mjs";
import { createDatabaseLocationStore, isSqliteDatabaseFile } from "./databaseLocation.mjs";
import { addTaskbarPlaybackButtons, createPlaybackTray } from "./desktopPlaybackControls.mjs";
import { createMediaProtocolHandler } from "./fileProtocol.mjs";
import { createKeyFinderService } from "./keyfinder.mjs";
import { registerMediaShortcuts } from "./mediaShortcuts.mjs";
import { createMiniPlayerController, MAIN_WINDOW_MIN_SIZE } from "./miniPlayer.mjs";
import { createTrustedRendererUrlCheck } from "./rendererSecurity.mjs";
import { createUpdateService } from "./updateCheck.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, "..");
const developmentAppIcon = path.join(appRoot, "build", "icons", "icon.png");
const developmentKeyFinderBinaries = [
  path.join(appRoot, "build", "keyfinder"),
  process.env.NEO_KEYFINDER_ROOT
    ? path.resolve(process.env.NEO_KEYFINDER_ROOT, "src-tauri", "binaries")
    : undefined,
  path.resolve(appRoot, "../neo-keyfinder/src-tauri/binaries"),
  path.resolve(appRoot, "../neo-key-finder/neo-keyfinder/src-tauri/binaries"),
].filter(Boolean);
const productionRendererPath = path.join(appRoot, "dist", "index.html");
// Packaged builds must never load (and trust) an externally supplied renderer URL.
const developmentRendererUrl = app.isPackaged ? undefined : process.env.MURO_DEV_URL;
const fallbackDragIconDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "muro-file",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

let mainWindow = null;
let miniPlayer = null;
let playbackTray = null;
let backend = null;
let databaseLocation = null;
let mediaShortcutRegistration = null;
let updates = null;

const isTrustedRendererUrl = createTrustedRendererUrlCheck({
  developmentUrl: developmentRendererUrl,
  productionRendererPath,
});

const assertTrustedRenderer = (event) => {
  if (
    !event.senderFrame ||
    event.senderFrame !== event.sender.mainFrame ||
    !isTrustedRendererUrl(event.senderFrame.url)
  ) {
    throw new Error("IPC request was not sent by the trusted application renderer");
  }
};

const registerTrustedHandler = (channel, listener) => {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedRenderer(event);
    return listener(event, ...args);
  });
};

const createFileDragIcon = () => {
  const candidates = [developmentAppIcon];
  try {
    const assetsDirectory = path.join(appRoot, "dist", "assets");
    const bundledLogo = fs
      .readdirSync(assetsDirectory)
      .find((name) => /^app-logo-.*\.png$/i.test(name));
    if (bundledLogo) candidates.unshift(path.join(assetsDirectory, bundledLogo));
  } catch {
    // The development icon or data URL fallback will be used instead.
  }

  for (const candidate of candidates) {
    const icon = nativeImage.createFromPath(candidate);
    if (!icon.isEmpty()) return icon.resize({ width: 32, height: 32 });
  }
  return nativeImage.createFromDataURL(fallbackDragIconDataUrl).resize({
    width: 32,
    height: 32,
  });
};

const unregisterApplicationMediaShortcuts = () => {
  mediaShortcutRegistration?.unregister();
  mediaShortcutRegistration = null;
};

const sendMediaAction = (action, source) => {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send("muro:event", "muro://media-control", { action, source });
};

const registerApplicationMediaShortcuts = () => {
  if (mediaShortcutRegistration) return;
  mediaShortcutRegistration = registerMediaShortcuts({
    globalShortcut,
    onAction: (action) => sendMediaAction(action, "global-shortcut"),
  });
};

const createWindow = async () => {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: MAIN_WINDOW_MIN_SIZE.width,
    minHeight: MAIN_WINDOW_MIN_SIZE.height,
    frame: false,
    title: "Muro Music",
    icon: app.isPackaged ? undefined : developmentAppIcon,
    backgroundColor: "#111111",
    webPreferences: {
      preload: path.join(here, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  });
  const createdWindow = mainWindow;
  createdWindow.once("ready-to-show", () => {
    addTaskbarPlaybackButtons(createdWindow, (action) => sendMediaAction(action, "taskbar"));
  });
  createdWindow.on("closed", () => {
    if (mainWindow === createdWindow) {
      mainWindow = null;
      miniPlayer = null;
    }
    unregisterApplicationMediaShortcuts();
  });

  const emitWindowState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("muro:event", "muro://window-maximized", {
        maximized: mainWindow.isMaximized(),
      });
    }
  };
  mainWindow.on("maximize", emitWindowState);
  mainWindow.on("unmaximize", emitWindowState);

  miniPlayer = createMiniPlayerController({
    window: createdWindow,
    screen,
    onChange: (active) => {
      if (!createdWindow.isDestroyed()) {
        createdWindow.webContents.send("muro:event", "muro://mini-player", { active });
      }
    },
  });
  // A reloaded renderer starts in the full layout, so the window follows.
  createdWindow.webContents.on("did-finish-load", () => miniPlayer?.exit());

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  mainWindow.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl)) event.preventDefault();
  });
  mainWindow.webContents.on("will-redirect", (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl)) event.preventDefault();
  });
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false);
    },
  );

  if (developmentRendererUrl) {
    await mainWindow.loadURL(developmentRendererUrl);
  } else {
    await mainWindow.loadFile(productionRendererPath);
  }
  registerApplicationMediaShortcuts();
};

const revealPlayer = async (small) => {
  try {
    if (!mainWindow) await createWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (small) miniPlayer?.enter();
    else miniPlayer?.exit();
    mainWindow.show();
    mainWindow.focus();
  } catch (error) {
    console.error("Failed to show the player:", error);
  }
};

const startApplication = async () => {
  if (!app.isPackaged && process.platform === "darwin") {
    app.dock?.setIcon(developmentAppIcon);
  }

  databaseLocation = createDatabaseLocationStore({ userDataDir: app.getPath("userData") });
  protocol.handle(
    "muro-file",
    createMediaProtocolHandler({
      isPathAllowed: (filePath) => backend?.canReadPath(filePath) ?? false,
    }),
  );

  const keyFinder = createKeyFinderService({
    binaryDirectories: app.isPackaged
      ? [path.join(process.resourcesPath, "keyfinder")]
      : developmentKeyFinderBinaries,
    emit: (sender, name, payload) => sender.send("muro:event", name, payload),
  });
  backend = createBackend({
    cacheDir: path.join(app.getPath("cache"), "covers"),
    artistProfileCacheDir: path.join(app.getPath("userData"), "artists"),
    emit: (sender, name, payload) => sender.send("muro:event", name, payload),
    keyFinder,
    fpcalcBinaryDirectories: app.isPackaged
      ? [path.join(process.resourcesPath, "fpcalc")]
      : [path.join(appRoot, "build", "fpcalc")],
    getDbPath: () => databaseLocation.getDbPath(),
    userDataDir: app.getPath("userData"),
    // Scrobbling session keys and tokens live here, encrypted with safeStorage.
    scrobbleCredentialsPath: path.join(app.getPath("userData"), "scrobbling.json"),
    safeStorage,
    openExternal: (url) => shell.openExternal(url),
    appVersion: app.getVersion(),
  });
  const pathAccess = backend.pathAccess;

  // Sent by the preload script, before any page script runs, to carry the
  // database location older versions kept in renderer settings over to the
  // main-process config. Ignored once a location has been recorded.
  ipcMain.on("muro:migrate-database-location", (event, legacy) => {
    try {
      assertTrustedRenderer(event);
      if (databaseLocation.needsMigration()) {
        const legacyDbPath =
          legacy?.useAutoDbPath === false &&
          typeof legacy?.dbPath === "string" &&
          legacy.dbPath.trim()
            ? legacy.dbPath.trim()
            : path.join(
                app.getPath("userData"),
                typeof legacy?.dbFileName === "string" && legacy.dbFileName.trim()
                  ? legacy.dbFileName.trim()
                  : "muro.db",
              );
        const result = databaseLocation.migrateLegacyLocation(legacyDbPath);
        if (result.rejectedLegacyPath) {
          console.warn(
            "Ignored a legacy database location that is not a SQLite database:",
            result.rejectedLegacyPath,
          );
        }
      }
    } catch (error) {
      console.error("Failed to migrate the database location:", error);
    }
  });
  registerTrustedHandler("muro:invoke", (event, command, args) =>
    backend.invoke(command, args ?? {}, event.sender),
  );
  registerTrustedHandler("muro:app-data-dir", () => app.getPath("userData"));
  registerTrustedHandler("muro:database-location", () => databaseLocation.describe());
  registerTrustedHandler("muro:choose-database-location", async (_event, options) => {
    const createNew = options?.mode === "create";
    const current = databaseLocation.getDbPath();
    const filters = [{ name: "Muro library database", extensions: ["db", "sqlite", "sqlite3"] }];
    const result = createNew
      ? await dialog.showSaveDialog(mainWindow, {
          title: "Create a new library database",
          defaultPath: path.join(path.dirname(current), "muro.db"),
          filters,
        })
      : await dialog.showOpenDialog(mainWindow, {
          title: "Open a library database",
          defaultPath: path.dirname(current),
          properties: ["openFile"],
          filters,
        });
    const selected = createNew ? result.filePath : result.filePaths?.[0];
    if (result.canceled || !selected) return null;
    const exists = fs.existsSync(selected);
    if (exists && !(fs.statSync(selected).size === 0 || isSqliteDatabaseFile(selected))) {
      throw new Error("The selected file is not a Muro library database");
    }
    const next = databaseLocation.setDbPath(selected);
    backend.databaseLocationChanged(current);
    return next;
  });
  registerTrustedHandler("muro:reset-database-location", async () => {
    const current = databaseLocation.describe();
    if (current.isDefault) return current;
    const confirmation = await dialog.showMessageBox(mainWindow, {
      type: "question",
      title: "Muro Music",
      message: "Switch to the database in the default location?",
      detail: `The current database stays at ${current.dbPath}.`,
      buttons: ["Cancel", "Switch"],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    });
    if (confirmation.response !== 1) return null;
    const next = databaseLocation.resetToDefault();
    backend.databaseLocationChanged(current.dbPath);
    return next;
  });
  // The automatic-backup folder is chosen here and persisted by the main
  // process, so the renderer never names the folder backups are written to
  // or pruned from.
  registerTrustedHandler("muro:choose-backup-folder", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Choose a folder for automatic backups",
      defaultPath: backend.backups.folder(),
      properties: ["openDirectory", "createDirectory"],
    });
    const selected = result.filePaths?.[0];
    if (result.canceled || !selected) return null;
    return backend.backups.setFolder(selected);
  });
  registerTrustedHandler("muro:reset-backup-folder", () => backend.backups.resetFolder());
  registerTrustedHandler("muro:open-backup-folder", async () => {
    const folder = await backend.backups.prepareFolder();
    const error = await shell.openPath(folder);
    if (error) throw new Error(error);
  });
  // Update checks and installer downloads. The renderer only ever names the
  // version it saw; release URLs and the downloaded file's path stay here.
  updates = createUpdateService({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    downloadsDir: () => app.getPath("downloads"),
    emit: (name, payload) => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
      mainWindow.webContents.send("muro:event", name, payload);
    },
    openPath: (filePath) => shell.openPath(filePath),
    showItemInFolder: (filePath) => shell.showItemInFolder(filePath),
    openExternal: (url) => shell.openExternal(url),
  });
  registerTrustedHandler("muro:update-status", () => updates.status());
  registerTrustedHandler("muro:update-check", (_event, options) =>
    updates.check({ manual: options?.manual === true }),
  );
  registerTrustedHandler("muro:update-download", (_event, version) =>
    updates.download(String(version ?? "")),
  );
  registerTrustedHandler("muro:update-cancel-download", () => updates.cancelDownload());
  registerTrustedHandler("muro:update-open-installer", () => updates.openInstaller());
  registerTrustedHandler("muro:update-show-installer", () => updates.showInstaller());
  registerTrustedHandler("muro:update-open-release-page", () => updates.openReleasePage());
  registerTrustedHandler("muro:clipboard-has-image", () => !clipboard.readImage().isEmpty());
  registerTrustedHandler("muro:cache-clipboard-cover-art", () => {
    const image = clipboard.readImage();
    if (image.isEmpty()) return null;
    return backend.invoke("cache_cover_art_from_bytes", { bytes: image.toPNG() });
  });
  registerTrustedHandler("muro:copy-image-to-clipboard", (_event, filePath) => {
    if (!backend.canReadPath(String(filePath ?? ""))) {
      throw new Error("The cover art could not be read");
    }
    const image = nativeImage.createFromPath(String(filePath ?? ""));
    if (image.isEmpty()) throw new Error("The cover art could not be read");
    clipboard.writeImage(image);
    return true;
  });
  // Text only (task error reports); the renderer's own clipboard API is denied
  // by the permission handler above.
  registerTrustedHandler("muro:copy-text-to-clipboard", (_event, text) => {
    if (typeof text !== "string" || text.length > 1_000_000) {
      throw new Error("The text could not be copied");
    }
    clipboard.writeText(text);
    return true;
  });
  registerTrustedHandler("muro:window-is-maximized", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    return window?.isMaximized() ?? false;
  });
  registerTrustedHandler("muro:window-control", (event, action) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return false;

    switch (action) {
      case "enterMiniPlayer":
        return window === mainWindow ? (miniPlayer?.enter() ?? false) : false;
      case "exitMiniPlayer":
        return window === mainWindow ? (miniPlayer?.exit() ?? false) : false;
      case "minimize":
        window.minimize();
        return false;
      case "toggleMaximize":
        if (miniPlayer?.isActive()) return false;
        if (window.isMaximized()) window.unmaximize();
        else window.maximize();
        return window.isMaximized();
      case "close":
        window.close();
        return false;
      default:
        throw new Error(`Unsupported window control action: ${String(action)}`);
    }
  });
  registerTrustedHandler("muro:open-dialog", async (_event, options) => {
    const properties = [];
    if (options.directory) properties.push("openDirectory");
    else properties.push("openFile");
    if (options.multiple) properties.push("multiSelections");
    const result = await dialog.showOpenDialog(mainWindow, {
      properties,
      filters: Array.isArray(options.filters) ? options.filters : undefined,
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    // What the user picks becomes usable by later commands in this session.
    pathAccess.grantDialogSelection({
      paths: result.filePaths,
      directory: Boolean(options.directory),
    });
    return options.multiple ? result.filePaths : result.filePaths[0];
  });
  registerTrustedHandler("muro:save-dialog", async (_event, options) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: typeof options.title === "string" ? options.title : undefined,
      defaultPath: typeof options.defaultPath === "string" ? options.defaultPath : undefined,
      filters: Array.isArray(options.filters) ? options.filters : undefined,
    });
    if (result.canceled || !result.filePath) return null;
    pathAccess.grantDialogSelection({ paths: [result.filePath], save: true });
    return result.filePath;
  });
  registerTrustedHandler("muro:open-external", async (_event, value) => {
    const url = new URL(String(value));
    const allowedHost =
      url.hostname === "musicbrainz.org" ||
      url.hostname.endsWith(".wikipedia.org") ||
      url.hostname === "commons.wikimedia.org" ||
      url.hostname === "www.last.fm" ||
      url.hostname === "www.theaudiodb.com" ||
      url.hostname === "fanart.tv" ||
      url.hostname === "www.deezer.com" ||
      url.hostname === "search.brave.com" ||
      url.hostname === "api.search.brave.com" ||
      url.hostname === "api-dashboard.search.brave.com" ||
      url.hostname === "acoustid.org" ||
      url.hostname === "listenbrainz.org" ||
      url.hostname.endsWith(".acoustid.org") ||
      url.hostname.endsWith(".fanart.tv");
    if (url.protocol !== "https:" || !allowedHost) throw new Error("External URL is not allowed");
    await shell.openExternal(url.toString());
  });
  registerTrustedHandler("muro:show-item-in-folder", (_event, value) => {
    const filePath = String(value || "");
    if (!path.isAbsolute(filePath) || !backend.canReadPath(filePath) || !fs.existsSync(filePath)) {
      throw new Error("Track source file does not exist");
    }
    shell.showItemInFolder(path.normalize(filePath));
  });
  ipcMain.on("muro:start-file-drag", (event, values) => {
    try {
      assertTrustedRenderer(event);
      const filePaths = [
        ...new Set(
          (Array.isArray(values) ? values : [])
            .slice(0, 1000)
            .filter((value) => typeof value === "string" && path.isAbsolute(value))
            .filter((value) => backend.canReadPath(value))
            .map((value) => path.normalize(value))
            .filter((value) => {
              try {
                return fs.statSync(value).isFile();
              } catch {
                return false;
              }
            }),
        ),
      ];
      if (filePaths.length === 0) return;

      event.sender.startDrag({
        file: filePaths[0],
        files: filePaths,
        icon: createFileDragIcon(),
      });
    } catch (error) {
      console.error("Failed to start native file drag:", error);
    }
  });
  registerTrustedHandler("muro:confirm-dialog", async (_event, message, options) => {
    const result = await dialog.showMessageBox(mainWindow, {
      type: options.kind === "warning" ? "warning" : "question",
      title: typeof options.title === "string" ? options.title : "Muro Music",
      message,
      buttons: ["Cancel", "OK"],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    });
    return result.response === 1;
  });
  ipcMain.on("muro:native-drag", (event, payload) => {
    try {
      assertTrustedRenderer(event);
    } catch {
      return;
    }
    // Only the preload script sends this channel, with paths Electron resolved
    // from a real OS drop, so dropped files and folders may be imported.
    if (payload?.kind === "drop" && Array.isArray(payload.paths)) {
      for (const droppedPath of payload.paths.slice(0, 10_000)) {
        if (typeof droppedPath !== "string") continue;
        try {
          if (fs.statSync(droppedPath).isDirectory()) {
            pathAccess.grantDirectory(droppedPath, { read: true, write: false });
          } else {
            pathAccess.grantFile(droppedPath, { read: true, write: false });
          }
        } catch {
          // A vanished drop target cannot be imported anyway.
        }
      }
    }
    event.sender.send("muro:event", "muro://native-drag", payload);
  });

  await createWindow();
  try {
    playbackTray = createPlaybackTray({
      icon: createFileDragIcon(),
      showWindow: () => void revealPlayer(false),
      showMiniPlayer: () => void revealPlayer(true),
      hideWindow: () => mainWindow?.hide(),
      sendAction: (action) => sendMediaAction(action, "tray"),
    });
  } catch (error) {
    console.warn("The desktop tray is unavailable:", error);
  }
  app.on("activate", () => {
    if (!mainWindow?.isVisible()) {
      void revealPlayer(false);
    }
  });
};

app
  .whenReady()
  .then(startApplication)
  .catch((error) => {
    console.error("Failed to start Muro Music:", error);
    app.quit();
  });

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  updates?.dispose();
  backend?.close();
});
app.on("will-quit", () => {
  playbackTray?.destroy();
  unregisterApplicationMediaShortcuts();
});
