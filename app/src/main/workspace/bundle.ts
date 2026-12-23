// Where the Workspace editor server comes from (docs/desktop-app.md, "Workspace").
//
// - Packaged app: the editor bundle in resources/editor (editor/workspace/scripts/bundle.mjs),
//   with its own Node.js in node/. The app's Electron cannot run it: the RunAsNode fuse is off,
//   and Theia forks its helpers with process.execPath (docs/decisions/0002-editor-integration.md).
// - Development: AEL_EDITOR_DIR names a bundle if set (with AEL_EDITOR_NODE, or else its node/),
//   else the checkout's editor/workspace runs on the `node` on PATH. Both overrides are ignored
//   in a packaged app.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface EditorBundle {
  /** The Node.js executable. In development this may be a bare `node`, found on PATH. */
  node: string;
  /** The application folder: THEIA_APP_PROJECT_PATH and the server's working folder. */
  root: string;
  /** lib/backend/main.js */
  main: string;
  /** The built-in VS Code extensions. */
  plugins: string;
  source: 'bundle' | 'override' | 'dev-checkout';
}

/** A problem the person (or developer) has to fix; the workspace shows it and does not retry. */
export class EditorSetupError extends Error {
  override name = 'EditorSetupError';
}

const Manifest = z.object({ schema: z.literal('ael-editor-bundle/1'), target: z.string(), theia: z.string(), node: z.string() });

export interface ResolveEditorOptions {
  packaged: boolean;
  resourcesPath: string;
  /** app.getAppPath(): the folder holding the app's package.json */
  appPath: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  exists?: (file: string) => boolean;
  readFile?: (file: string) => string;
}

export function resolveEditorBundle(options: ResolveEditorOptions): EditorBundle {
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const readFile = options.readFile ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const p = options.platform === 'win32' ? path.win32 : path.posix;
  const exe = options.platform === 'win32' ? 'node.exe' : 'node';

  const fromBundle = (root: string, source: EditorBundle['source'], node?: string): EditorBundle => {
    const manifest = p.join(root, 'EDITOR.json');
    if (!exists(manifest)) throw new EditorSetupError(`There is no editor in ${root} (EDITOR.json is missing). Reinstall AEL.`);
    try {
      Manifest.parse(JSON.parse(readFile(manifest)));
    } catch {
      throw new EditorSetupError(`The editor in ${root} is damaged (EDITOR.json is invalid). Reinstall AEL.`);
    }
    const bundle = {
      node: node ?? p.join(root, 'node', exe),
      root,
      main: p.join(root, 'lib', 'backend', 'main.js'),
      plugins: p.join(root, 'plugins'),
      source,
    };
    for (const file of [bundle.main, ...(node ? [] : [bundle.node])]) {
      if (!exists(file)) throw new EditorSetupError(`The editor in ${root} is incomplete (${p.relative(root, file)} is missing). Reinstall AEL.`);
    }
    return bundle;
  };

  if (options.packaged) return fromBundle(p.join(options.resourcesPath, 'editor'), 'bundle');

  const overrideDir = options.env.AEL_EDITOR_DIR?.trim();
  const overrideNode = options.env.AEL_EDITOR_NODE?.trim() || undefined;
  if (overrideDir) return fromBundle(p.resolve(overrideDir), 'override', overrideNode);

  const root = p.resolve(options.appPath, '..', 'editor', 'workspace');
  const main = p.join(root, 'lib', 'backend', 'main.js');
  if (!exists(main)) {
    throw new EditorSetupError(`No editor found for development: ${main} is missing. Run \`pnpm build\` and \`pnpm plugins\` in editor/workspace.`);
  }
  return { node: overrideNode ?? 'node', root, main, plugins: p.join(root, 'plugins'), source: 'dev-checkout' };
}
