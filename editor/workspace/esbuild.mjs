/**
 * The Workspace editor's build (Theia keeps this file; it regenerates the gen-esbuild.*.mjs
 * files it imports on every `theia build`).
 *
 * AEL's changes to Theia's defaults:
 * - `drivelist` resolves to ./stubs/drivelist.cjs, a pure-JavaScript stand-in (see that file),
 *   so the backend carries no native module that would have to be downloaded at install time.
 * - `@vscode/windows-ca-certs` stays external on every platform, as Theia's own plugin keeps it
 *   everywhere but on Windows. Its addon is not built (pnpm-workspace.yaml), so on Windows the
 *   require fails at run time; @vscode/proxy-agent catches that and uses Node.js's own root
 *   certificates (docs/decisions/0002-editor-integration.md).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { browserOptions, watch } from './gen-esbuild.browser.mjs';
import { nodeOptions } from './gen-esbuild.node.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('esbuild').Plugin} */
const aelStubs = {
    name: 'ael-stubs',
    setup(build) {
        build.onResolve({ filter: /^drivelist$/ }, () => ({ path: path.join(here, 'stubs', 'drivelist.cjs') }));
        build.onResolve({ filter: /^@vscode\/windows-ca-certs$/ }, (args) => ({ path: args.path, external: true }));
    }
};
nodeOptions.plugins = [aelStubs, ...(nodeOptions.plugins ?? [])];

const browserContext = await esbuild.context(browserOptions);
const nodeContext = await esbuild.context(nodeOptions);

if (watch) {
    await Promise.all([browserContext.watch(), nodeContext.watch()]);
} else {
    try {
        await browserContext.rebuild();
        await browserContext.dispose();
        await nodeContext.rebuild();
        await nodeContext.dispose();
    } catch {
        process.exit(1);
    }
}
