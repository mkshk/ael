# Licence texts for the editor bundle

Eclipse Theia's npm packages carry no licence file, so these are copied from its repository
at the tag the editor uses: <https://github.com/eclipse-theia/theia/tree/v1.78.1>. Theia is
under EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0; EPL-2.0 asks that a copy of the
licence travel with every copy of the program. `scripts/bundle.mjs` copies this folder into the
bundle's `licences/`, next to the licences of Monaco, node-pty, @parcel/watcher and ripgrep.
Node.js's licence goes into `node/LICENSE`, and each built-in extension keeps its own
licence in `plugins/<id>/extension/`.

| File | SHA-256 |
| --- | --- |
| theia-LICENSE-EPL | `8c349f80764d0648e645f41ef23772a70c995a0924b5235f735f4a3d09df127c` |
| theia-LICENSE-GPL-2.0-ONLY-CLASSPATH-EXCEPTION | `7d74322f208420b6886c40eda1c7d1bad618f12e067af934f02bc9bbfcc038ae` |
| theia-LICENSE-MIT.txt | `cfca8e97a3cb58c3a8004c4642dfec191b09d3e76a322c232d0b7edf3d66aa7c` |
| theia-LICENSE-vscode.txt | `39e379a27a642e8146a3c1a089fa96cf8221d2233a7f5821e33a91da7dacfc3b` |
| theia-NOTICE.md | `34ccf26888137fe0cd1f6ba0d2ebe7b41de22cb9a25e64360f9ec41a88aae318` |
