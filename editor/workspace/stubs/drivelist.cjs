// Stands in for the `drivelist` package in the Workspace backend (see ../esbuild.mjs).
//
// Theia uses drivelist only to list drives as roots in its own file dialogs. The real package
// is a native module whose install script downloads a binary from GitHub, and AEL opens
// workspace folders through the desktop app's native dialog anyway. This lists the drive
// letters that exist on Windows, and no drives elsewhere (Theia then offers the file system
// root), in the shape Theia reads: [{ mountpoints: [{ path }] }].
'use strict';
const fs = require('node:fs');

exports.list = async function list() {
  if (process.platform !== 'win32') return [];
  const drives = [];
  for (let code = 'C'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
    const root = `${String.fromCharCode(code)}:\\`;
    try {
      fs.accessSync(root);
      drives.push({ device: root, description: root, mountpoints: [{ path: root }] });
    } catch {
      // No such drive, or an empty one (a card reader): not listed.
    }
  }
  return drives;
};
