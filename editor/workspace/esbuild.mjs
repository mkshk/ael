/**
 * The Workspace editor's build (Theia keeps this file; it regenerates the gen-esbuild.*.mjs
 * files it imports on every `theia build`).
 *
 * AEL's changes to Theia's defaults:
 * - `drivelist` resolves to ./stubs/drivelist.cjs, a pure-JavaScript stand-in (see that file),
 *   so the backend carries no native module that would have to be downloaded at install time.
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
