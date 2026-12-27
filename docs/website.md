# The website (`web/`)

Status: **M4b, built and tested locally; not deployed yet.** The site is a Next.js 16 app in the
pnpm workspace. The owner deploys it on Vercel ([below](#deploying-on-vercel)). The privacy
policy is in effect from the day it was published (decision 0018). The terms are a draft until limitation of
liability and governing law are written.

| Page | Path | What it does |
|---|---|---|
| Home | `/` | What AEL is, how it works, local first, and the project's status |
| Download | `/download` | The latest GitHub Release's installers for each system, with SHA-256 checksums; the visitor's system first |
| Docs | `/docs` | Getting started with the desktop app; links to the full docs on GitHub |
| Privacy | `/privacy` | Every place data can go: the account (Supabase, Resend), update checks and downloads, what goes out only when the person chooses it (web access, search, cloud models, mail, LinkedIn, MCP servers), the website's hosting. In effect |
| Terms | `/terms` | Licences, the account, acceptable use, no warranty. Draft: liability and governing law to be written |
| Sign-in hand-off | `/auth/callback` | Passes the code from a sign-in email to the app ([below](#the-sign-in-hand-off)) |

Every page renders without JavaScript, except the hand-off, which needs it to read the code.
The site uses the app's design tokens (`app/src/renderer/src/styles/tokens.css`) and follows the
system's light or dark setting.

## What the site loads and sends

- No cookies, analytics, trackers or third-party resources. The font (Inter) is served from the
  site itself.
- Every response carries a Content-Security-Policy:
  - everything is `'self'`, with `frame-ancestors 'none'`, `form-action 'none'` and
    `base-uri 'none'`;
  - scripts allow `'unsafe-inline'`, because Next.js puts each page's data in inline scripts.
    Nonces would make every page dynamic, and the site renders no user content as HTML.
- Every response also carries `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff` and a restrictive `Permissions-Policy`
  (`web/security-headers.ts`).
- The download page asks the GitHub API for the latest release from the server, at most every
  ten minutes (incremental static regeneration). The visitor's browser does not call GitHub until
  they click a download.
- Next.js build telemetry is off (`NEXT_TELEMETRY_DISABLED=1` in `scripts/dev-env.sh`, CI and
  the Vercel project).

## The sign-in hand-off

When the desktop app has a website configured, the link in a sign-in email goes to Supabase,
then lands on `/auth/callback?lb=<port>&code=...`. `web/lib/callback.ts` checks the code (or the
error) with the same patterns as the app, then the page:

1. removes the code from the address bar and history (`history.replaceState`);
2. opens `ael://auth/callback?code=...` once by itself, and offers an **Open AEL** button;
3. offers the app's loopback address, `http://127.0.0.1:<port>/auth/callback?code=...`, for when
   the `ael://` link does not open the app (an unpackaged build, or no handler registered);
4. explains expired or used links in plain words, and passes the error on to the app.

Nothing else from the address is passed on. The code is useless without the PKCE secret the app
kept when it sent the email. The page is static, never cached (`Cache-Control: no-store`) and
not indexed (`X-Robots-Tag` and a robots meta tag).

## Download page

`web/lib/releases.ts` reads `GET /repos/mkshk/ael/releases/latest`:

- **No release** (404): the page says so. There is none until the owner publishes v0.1.0 ([RELEASING.md](RELEASING.md)).
- **GitHub unreachable or rate-limited:** the page links to GitHub Releases.
- **Drafts and pre-releases:** ignored.
- **Links:** only those to this repository's release downloads.
- **Naming:** installers must be named `AEL-<version>-<os>-<arch>.<ext>`:
  - `<os>`: `mac`, `win` or `linux`;
  - `<arch>`: `arm64` or `x64`;
  - `<ext>`: `.dmg`, `.exe`, `.msi`, `.AppImage`, `.deb`, `.rpm`, or `.zip` / `.tar.gz`.

  Other assets are left out: engine bundles, `.blockmap`, update metadata, the notices and SBOMs.
  `app/scripts/package.mjs` names its installers this way, and `web/tests/releases.test.ts` checks
  each name it builds, the Windows portable zip included.
- **Opening AEL the first time:** while the installers are not signed, the page says how to get past
  Gatekeeper (Open Anyway in Privacy & Security), SmartScreen (More info, Run anyway) and Smart App
  Control (which allows no exception), and how to run the AppImage, the `.deb` and the archive.
- **Checksums:** the SHA-256 shown for each file is the `digest` GitHub records for the asset. A
  `SHA256SUMS` asset is linked when there is one.

## Development

```sh
. scripts/dev-env.sh
pnpm install
pnpm --filter @ael/web dev
```

The site runs on `http://localhost:3000`.

| Command (in `web/`) | What it does |
|---|---|
| `pnpm typecheck` | Generates Next's route types, then runs `tsc` |
| `pnpm test` | Unit tests (`web/tests/`): the hand-off rules, system detection, release parsing and the headers |
| `pnpm build` | The production build |
| `pnpm check:pages --shots <folder>` | Starts the built site, loads every page in Electron's Chromium, checks the hand-off page and the headers, and saves light and dark screenshots. On Linux CI it runs under `xvfb-run` |

The `website` CI job runs all four on Linux and uploads the screenshots.

## Deploying on Vercel

The owner connects the repository; no Vercel token passes through CI or the agent.

1. In Vercel, **Add New → Project**, import `mkshk/ael`.
2. **Root Directory:** `web`. Leave **Include files outside the root directory in the Build
   Step** on: the site imports the app's design tokens.
3. **Framework Preset:** Next.js (detected).
4. **Install Command:** `pnpm install --frozen-lockfile --filter @ael/web...`. This installs only
   the site's dependencies, not Electron's build tools.
5. **Environment Variables**, for all environments:
   - `ENABLE_EXPERIMENTAL_COREPACK=1`, so Vercel uses the pnpm version in `packageManager`
     (`pnpm@12.30.1`);
   - `NEXT_TELEMETRY_DISABLED=1`.
6. **Node.js Version:** the newest Vercel offers. Next.js 16 needs 20.9 or later.
7. Deploy. Each pull request then gets a preview URL.
8. Turn off the **Vercel Toolbar** for previews (Project Settings → General): it loads a script
   from `vercel.live`, which the site's Content-Security-Policy blocks.
9. Once the site has its production domain, set it as the Supabase **Site URL**
   ([supabase/SETUP.md](../supabase/SETUP.md), step 2) and as the repository variable
   `AEL_SITE_URL` (step 6).

Steps 4 to 8 have not been tried on Vercel yet. If a build fails there, the Vercel build log
says which step.
