# Spike: computer use on the CI runners (M6c)

Not for merging. This branch replaces CI with one job that runs `main.js` in Electron on Linux
(Xvfb, AT-SPI on), Windows and macOS. `main.js` opens a target window that records what reaches it,
an overlay window and a global shortcut, takes a screenshot with `desktopCapturer`, and drives the
Python helper `hands.py` (ctypes: XTest, SendInput, CGEvent; AT-SPI2, UI Automation, AX trees).
Each job uploads `results.json` and `screen.png`.
