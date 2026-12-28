// The overlay while computer use has a session (docs/decisions/0012): a coloured frame around every display
// (decision 0024) and a banner with Stop on the primary one, always on top, on every workspace. The frame lets mouse clicks through; the
// banner takes them only for Stop. Both are kept out of screen captures where the OS allows it (macOS,
// Windows); on Linux the helper sees them as AEL's own windows and never acts on them.
import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle } from 'electron';

export interface OverlayDeps {
  create: (options: BrowserWindowConstructorOptions) => BrowserWindow;
  /** The primary display's bounds and work area. */
  display: () => { bounds: Rectangle; workArea: Rectangle };
  /** Every display's bounds, for the frame; the primary display's alone when left out. */
  displays?: () => { bounds: Rectangle }[];
  /** The banner page (overlay.html in the renderer build). */
  bannerUrl: string;
  preload: string;
}

const EDGE = 4;
const BANNER = { width: 520, height: 48 };
const COLOUR = '#e5484d';

/** The four edges of a rectangle, `edge` pixels thick. */
export function frameRects(bounds: Rectangle, edge = EDGE): Rectangle[] {
  const { x, y, width, height } = bounds;
  return [
    { x, y, width, height: edge },
    { x, y: y + height - edge, width, height: edge },
    { x, y: y + edge, width: edge, height: height - 2 * edge },
    { x: x + width - edge, y: y + edge, width: edge, height: height - 2 * edge },
  ];
}

export class Overlay {
  private frame: BrowserWindow[] = [];
  private banner: BrowserWindow | null = null;

  constructor(private readonly deps: OverlayDeps) {}

  get shown(): boolean {
    return this.banner !== null;
  }

  /** Whether these contents are the banner's (its IPC calls are the app's own). */
  ownsContents(id: number): boolean {
    return !!this.banner && !this.banner.isDestroyed() && this.banner.webContents.id === id;
  }

  show(): void {
    if (this.banner && !this.banner.isDestroyed()) return;
    const { bounds, workArea } = this.deps.display();
    const common: BrowserWindowConstructorOptions = {
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
    };
    const all = this.deps.displays?.().map((d) => d.bounds) ?? [];
    for (const rect of (all.length > 0 ? all : [bounds]).flatMap((b) => frameRects(b))) {
      const win = this.deps.create({ ...common, ...rect, focusable: false, backgroundColor: COLOUR });
      this.raise(win);
      win.setIgnoreMouseEvents(true);
      win.showInactive();
      this.frame.push(win);
    }
    const banner = this.deps.create({
      ...common,
      x: Math.round(workArea.x + (workArea.width - BANNER.width) / 2),
      y: workArea.y + EDGE + 6,
      width: BANNER.width,
      height: BANNER.height,
      focusable: false,
      backgroundColor: '#1f1f23',
      title: 'AEL is controlling this computer',
      webPreferences: {
        preload: this.deps.preload,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        spellcheck: false,
        devTools: false,
      },
    });
    this.raise(banner);
    banner.once('ready-to-show', () => banner.showInactive());
    void banner.loadURL(this.deps.bannerUrl);
    this.banner = banner;
  }

  private raise(win: BrowserWindow): void {
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setContentProtection(true);
  }

  hide(): void {
    for (const win of [...this.frame, ...(this.banner ? [this.banner] : [])]) {
      if (!win.isDestroyed()) win.destroy();
    }
    this.frame = [];
    this.banner = null;
  }
}
