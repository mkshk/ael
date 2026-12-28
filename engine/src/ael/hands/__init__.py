"""The computer-use helper: the desktop app starts it, and only the app talks to it (docs/decisions/0012).

    python -I -m ael.hands

It reads one JSON request per line on stdin and writes one JSON answer per line on stdout. It sees the
screen through the OS's accessibility API and acts with injected pointer and keyboard events:

- Linux, X11: XTest through libX11 and libXtst; AT-SPI2 over D-Bus (jeepney, `pip install 'ael[computer]'`).
- Linux, Wayland: the desktop's RemoteDesktop portal, in one window the person shares, and its picture through
  PipeWire and GStreamer; AT-SPI2 for which window is in front (ael.hands.wayland, decision 0024).
- Windows: SendInput; UI Automation through one PowerShell process that stays running.
- macOS: CGEvent and the AX API; both need the Accessibility permission of the app that started it.

The engine never starts it: computer use runs only in the desktop app, which shows the overlay, holds the
stop key and kills this process to stop. Screenshots are the app's (Electron's desktopCapturer), except on
Wayland, where the helper reads the shared window's stream (the `frame` op).

Before every action it looks up who owns the window at the point and who has the keyboard, and it refuses
an action on the processes it was told to protect (the app's own) or on an element other than the one it
was told to expect. Coordinates are the OS's: physical pixels on Windows and X11, points on macOS.
"""
