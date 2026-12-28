# Backups, export and restore

Settings → Backups keeps copies of the open profile and can put one back. All three actions use the
same archive, a `.aelbackup` file:

- **Daily backups**: AEL makes one a day while it runs, in the profile's `backups/` folder, and keeps
  the newest 7.
- **Back up now** makes one there at once.
- **Export…** writes one to a file the person chooses.
- **Restore** puts a backup from the list back. **Restore from a file…** does the same with any
  `.aelbackup` file, after AEL has checked it.

The code is in `engine/src/ael/backup.py` (the archive) and `app/src/main/data/backups.ts` (the
schedule, the list and the restore steps). The decision is
[0018](decisions/0018-m10-hardening.md).

## What a backup holds

A backup holds the profile folder (`<data>/profiles/<profile>/`, see
[desktop-app.md](desktop-app.md#data-folders)):

- the policy (`ael.toml`), saved tools, packs and their grants;
- the editor's documents and drafts, the task threads and the Workspace's recent folders;
- the runs' working files (`work/`, `runs/`), and in `.ael/` the packs' tables, AEL's documents
  (`documents.sqlite3`, with each document's history) and the do-not-mail list;
- the runs, their events and approvals, and the memory index.

The runs and the memory go in as SQLite snapshots, whichever run store the profile uses. A
PostgreSQL profile is copied into SQLite for the archive and copied back on a restore. An archive
made on one computer can therefore be restored on another with either store.

What a backup leaves out:

- **Secrets.** API keys, passwords, sign-in tokens and the editor's secrets stay in the settings
  folder or the profile, encrypted with the OS keychain. A file named like a secret store
  (`secrets.json`, `auth.json`, `*-secrets.json`) is never written into an archive, even inside
  the profile. On another computer, the person enters the keys again in Settings.
- **Models, modules and runtimes.** They are in the data folder, outside the profile, and can be
  downloaded again.
- **The profile's own `backups/` folder**, links (symbolic links and, on Windows, junctions: they are
  not followed), and anything that is not a regular file.
- **The tool index** (`.ael/tools-index.sqlite3`, engine/docs/TOOLS.md). It is made from the tools
  themselves, and the engine builds it again when it is missing.

The manifest lists every file left out, and the restore dialog says how many there were.

## The archive

A `.aelbackup` file is a zip archive:

```
ael-backup.json        the manifest
profile/...            the profile's files
store/runs.sqlite3     the runs, events and approvals
store/memory.sqlite3   the memory index
```

The manifest (format `ael-backup/1`) gives the time, the AEL version, the profile's name, the run
store it came from, counts of runs and memory items, and the path, size and SHA-256 of every file.
Archives are written as `<name>.part` and renamed when complete. They are readable by the owner
only (mode 600 on macOS and Linux).

Before a restore the engine checks the whole archive and refuses one that:

- is not a zip or has no manifest;
- has a format it does not know;
- holds a name that could leave the profile, such as `..`, an absolute path, a drive letter, a
  backslash, a control character or a Windows device name;
- holds a symlink, a folder entry, an encrypted member, a duplicate, or a file the manifest does
  not list;
- has a member whose size or SHA-256 differs from the manifest.

A refused archive changes nothing.

## Restoring

A restore replaces the open profile with the backup's. It needs a click (or a key press) on the
dialog's button: a page cannot start one by script (the presence check in
[desktop-app.md](desktop-app.md#approvals-and-user-presence)). The steps:

1. The engine reads the archive's manifest, and the dialog says when and by which version it was
   made, what it holds, and whether it comes from another account's profile.
2. AEL backs up the current state (a **Before a restore** backup), so the restore can be undone by
   restoring that one.
3. The Workspace editor closes and the engine stops.
4. `ael profile restore` unpacks the archive into a folder next to the profile and checks every
   file against the manifest. For a PostgreSQL profile it then replaces the profile's runs and
   memory in its database.
5. The profile's `backups/` folder and its secret files move or copy into the new folder. The new
   folder then takes the profile's place, and the old one is deleted.
6. The engine starts again and the window reloads.

If a step fails, the profile folder stays as it was and the engine starts again. For a PostgreSQL
profile, the database has already changed by step 4: restore the **Before a restore** backup to go
back. Disk space is checked first: a restore needs the archive's unpacked size free, plus 64 MB.

## From the command line

The app runs these. They also work on their own, with the engine installed
([engine/README.md](../engine/README.md)):

```
ael profile backup  --data-dir DIR --profile NAME [--store URL] [--out FILE] [--kind manual]
ael profile restore --data-dir DIR --profile NAME [--store URL] FILE
ael profile inspect FILE
```

- `--store` is the profile's run store (`sqlite:///…` or `postgresql://…`). Without it, the store
  is the profile's own `runs.sqlite3`. With `--store-stdin`, the URL comes on stdin as one JSON
  line, `{"store": URL}`, so a password never appears in the process list; the app uses this.
- Each command prints one line of JSON: the manifest (`inspect`, without the file list), the new
  file and its manifest (`backup`), or the counts restored (`restore`).
- `restore` reports its steps on stderr, as `ael: restore: <step>`. The engine must not be running
  on the profile during a restore.
- Exit codes: 0 done, 1 failed (the message is on stderr), 2 a usage error.

## Not built yet

- Backups of more than the open profile. Each account's profile is backed up while it is open.
- A choice of how many daily backups to keep, or a schedule other than daily.
- Encrypted archives. An exported archive is as private as the place it is saved: it holds the
  profile's runs, memory and files, though no secrets.
