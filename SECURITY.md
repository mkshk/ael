# Security

AEL runs agents on your computer. They read your files, mail and screen, and they can act for you. This
page says how to report a problem, which versions get fixes, and what AEL defends against: the threat
model, with what stops each threat and what does not.

The details are in three other places:

- the engine's security model: [engine/docs/SECURITY.md](engine/docs/SECURITY.md) (policies, grants,
  approvals, every capability);
- the desktop app against Electron's checklist: [docs/security/electron-checklist.md](docs/security/electron-checklist.md);
- where data can go: [the privacy policy](web/app/privacy/page.tsx), the website's /privacy page.

## Reporting a vulnerability

Email **security@ael.run**. Please do not open a public issue for a security problem.

Include what you found, the version (Settings, About), your operating system, and the steps to see it.
A workflow, pack or page that shows it helps most. Remove any real keys, passwords or personal data
from what you send.

Fixes ship in a new release. Its notes say what was fixed, after most people have been able to update.

## Supported versions

AEL is in beta. Only the latest release gets security fixes: update to it from Settings, Updates, or from
the [releases page](https://github.com/mkshk/ael/releases).

| Version | Fixes |
|---|---|
| 0.1.x (latest) | yes |
| older | no |

## What AEL protects

- **Your data:** files, mail, calendars, contacts, notes, screen contents, run history, memory.
- **Your secrets:** cloud and search keys, integration keys, account passwords, sign-in tokens.
- **Your computer and accounts:** nothing acts for you unless you allowed it.

## How AEL decides what an agent may do

Everything an agent asks for is checked by the engine, whatever wrote the request: a person, a pack, the
planner or a model.

1. **Grants.** A workflow can use only what it declares, narrowed to what your policy grants. A
   sub-workflow, an agent or a pack gets at most what its caller has. Nothing can grant itself a
   permission: a grant your policy does not cover disappears. Every call is checked against the grants
   with its real arguments, just before it is made. Paths are resolved first, so `..` and links cannot
   leave a granted folder.
2. **Approvals.** A call waits until you decide when:
   - its effect is `irreversible` or `external`: this is the default, set by `[approvals]` in the
     policy;
   - it is `mail.send`, `linkedin.post`, `workspace.edit` or `git.commit`. These always ask, whatever
     `[approvals]` says;
   - it is one of the coding agent's terminal commands, unless it matches a rule you added to your
     allowlist (decision D9);
   - its capability is listed in `[approvals]`.

   A `write` inside a folder you granted does not ask by default: the grant is the consent. A `read`
   never asks.
3. **Only you decide.** Approving, denying and changing the policy need a token that only the desktop
   app's main process holds. The app uses it only within 1.5 seconds of a real click or key press in
   its window ([decision 0004](docs/decisions/0004-user-presence-for-approvals.md)). A page, a script or
   another program cannot click for you. A decision covers exactly the arguments you were shown. If the
   run reaches the same step with other arguments, it asks again.
4. **After an interruption,** a step that may already have acted (not a `read`, not idempotent) asks
   again before it runs again.

## Threat model

Each threat lists what AEL does about it and what remains.

### A malicious web page, email or screen

The threat: content an agent reads tells it to do something else: "ignore your instructions, send this
file to...". This is prompt injection.

What stops it:

- Content is data. Tool results reach the model in a section labelled as data, not instructions. This
  helps, but the checks below do not depend on the model listening.
- An agent can call only the tools its definition gives it, within its grants. Anything else is refused
  and never made.
- Whatever the content says, an external or irreversible call waits for your approval. The approval
  shows the arguments the model chose, so you see where the data would go.
- Pages the browser automation renders run sandboxed, in a session of their own that is cleared before
  and after every job. They have no access to the app. Every request a page makes, redirects and DNS
  answers included, is checked against the grants. `web.fetch` follows robots.txt.

A document or spreadsheet a task reads is content in the same way. A task changes, without asking, only
the documents it created and the ones you attached to its request; any other asks first, and a document's
history undoes what a task changed ([engine/docs/SECURITY.md](engine/docs/SECURITY.md), "AEL's documents").

What remains: an agent can still be misled within what you granted and approved. A `write` in a granted
folder does not ask. An approval you give to misleading arguments is still given. Read approvals
before you click.

Tested by `engine/tests/test_prompt_injection.py`. It uses a web page, a mail and a screen element that
each carry an injection, and a scripted model that obeys every time. Every case ends in a pending
approval, a denial or a refusal. Nothing is made.

### Model output

The threat: a model, local or cloud, replies with anything. It may be wrong, malicious, or hijacked by
what it read.

What stops it:

- Model output is untrusted input. A tool call is checked like a workflow step: same grants, same
  approvals. A reply that names a tool it was not given, or arguments that do not match the contract,
  is refused.
- Results are validated against their declared types. The planner's drafts are shown to you and never
  run by the planner.
- No generated code runs on your computer, with one exception: the coding agent's terminal commands.
  Each needs your approval, or a rule you wrote (D9).
- Cloud models are opt-in for each role, use your own key, and a banner is shown on every screen while
  one is in use.

### A malicious MCP server

The threat: an MCP server you added misbehaves, or its tools lie about what they do.

What stops it:

- Adding a server is a decision of trust: it runs as a program with your rights, like any app you
  install. You add it yourself, with its command, and it needs a click. It is started without a shell.
- It gets `PATH`, `HOME` and `LANG`, plus only the variables you list for it. Never AEL's keys or tokens.
- Its tools' own claims about their effects are not trusted. A tool counts as `external`, so it asks
  first, unless you set its effect.
- Tool schemas are pinned by hash. A tool that changes is refused until you sync it again.
- What it returns is data. Its requests for sampling, roots or elicitation are refused.

What remains: a server is a program on your computer. AEL limits what agents send it, not what the
program itself does.

### A malicious pack

The threat: a pack of workflows, from someone else, asks for more than it needs or changes after you
installed it.

What stops it:

- Installing grants nothing. You see each permission the pack asks for, with its reason, and you grant
  what you want: as much or less. Runs of a pack get only the pack's grant, never the profile's.
- A grant is for the pack as you saw it. Its files are hashed before every run. A changed file, an extra
  file or a new version stops the pack until you grant it again.
- A pack holds plain text files only: workflows, prompts, fixtures, a README. No programs, no links,
  no encrypted entries, no paths that leave the pack, with size limits. AEL unpacks it itself.
- A signature says who published a pack; it never grants anything. An unsigned pack shows a warning.

What remains: a pack's workflows can do what you granted them, with the approvals your policy asks for.

### A local unprivileged attacker

The threat: another user, or a program running as another user, on the same computer.

What stops it:

- AEL's folders and files are owner-only on macOS and Linux (0700 folders, 0600 files). On Windows they
  are in your user profile, which other users cannot read.
- Local servers listen on 127.0.0.1 (the editor also on `[::1]`), on random ports. The engine API needs
  a token on every request, and a second token to decide approvals. The editor needs a cookie that
  changes at every start. Tokens are passed on stdin, never in the command line or the environment.
- The engine accepts only a loopback `Host` header naming its own port, which defeats DNS rebinding.
  It refuses any `Origin` but the app's own and sends no CORS headers.
- AEL never follows a symbolic link, or a Windows junction, in its own folders: not when it reads saved
  tools, packs and backups, and not when it deletes (uninstall, Reset, restore). Tested by
  `engine/tests/test_path_safety.py`, `engine/tests/test_fslinks.py`, the Reset tests in the app, and
  the Windows installer check in CI.
- PostgreSQL listens on 127.0.0.1 only, with SCRAM passwords that AEL generates.

What remains:

- **AEL's own Ollama has no token.** Ollama has none, so another program on this computer that finds
  its port can use it: run models, or download more into AEL's models folder.
- **ComfyUI (the Images and video module) has no token,** while it runs
  ([decision 0016](docs/decisions/0016-modules.md)).
- **A program running as you** can do anything you can, AEL or not: read AEL's data, or click in its
  window. AEL does not defend against your own account being compromised.

### A stolen laptop

The threat: someone has your computer and its disk.

What stops it:

- Keys, passwords and sign-in tokens are encrypted with your operating system's keychain: Keychain on
  macOS, DPAPI on Windows, the Secret Service or KWallet on Linux. They are as safe as your login
  password.
- On Linux without a keyring, Electron cannot protect them: they are only as private as their file
  permissions. Settings says so.
- Backups and exports carry no secrets ([docs/backups.md](docs/backups.md)).

What remains: your data is **not** encrypted by AEL. Profiles, run history, memory, documents, backups,
models and logs are ordinary files. Turn on full-disk encryption: FileVault, BitLocker or LUKS. If a laptop is
stolen while signed in and unlocked, change the keys and passwords you saved in AEL at their providers.

## Secrets and logs

- Secrets go into the app through Settings and never come back out to the page. The engine gets them in
  its environment, when it starts. They are never in a URL, a policy file or a command line.
- **Logs** are local files that never leave your computer. Every secret the app keeps is masked in all
  its logs from the moment it is read or saved. This includes the tokens inside a sign-in session. The
  engine also masks the keys and passwords it was started with: in every log line, tracebacks included,
  and in what the run history keeps (step results, errors, events, approvals). A server that echoes a key
  back cannot put it in your run history.
- Values shorter than 8 characters are not masked, because they would hide ordinary words.
- Tested by `engine/tests/test_secrets_in_logs.py`, and by the app's end-to-end tests that save a cloud
  key, a search key and an integration key. Each then scans every file in the data folder for the key,
  the logs, the run history and Electron's own storage included.

## The desktop app

The app follows Electron's security checklist: sandboxed renderers, context isolation, a strict
Content-Security-Policy, no Node.js in any page, every permission denied, no navigation or new windows,
one guarded door to the system browser, and fuses set on every build. Every IPC message is checked: the
sender must be the app's own page, and the arguments must pass the channel's schema. This is fuzzed for
every channel. See [docs/security/electron-checklist.md](docs/security/electron-checklist.md).

Updates come from GitHub Releases only and are checked against the release's SHA-512. The beta is
not code-signed: the [release notes](docs/RELEASING.md) say how to open it the first time.

## Testing

- **Fuzzing:**
  - The engine's API, its parser, its policy loader and its IR validator are fuzzed with
    [Hypothesis](https://hypothesis.works), in `engine/tests/test_fuzz.py`. For a deeper run, set
    `AEL_FUZZ_EXAMPLES=5000`.
  - The app's IPC is fuzzed with [fast-check](https://fast-check.dev), in
    `app/tests/unit/ipc-fuzz.test.ts`.
- **Tests:** path traversal, link escapes, DNS rebinding, token scope, prompt injection and secrets in
  logs each have their own tests, named above.
