"""The desktop's portal (xdg-desktop-portal) for computer use on Wayland (decision 0024).

One RemoteDesktop session per computer-use session. The desktop's own dialog asks the person to share one
window and to allow input. The pointer and keyboard go into that window through the portal's Notify methods,
in the shared stream's coordinates, which the compositor maps. Its picture comes from the stream through
PipeWire, read with GStreamer's pipewiresrc. Nothing is kept between sessions (no restore token), so each
session asks again. When the person stops sharing from the desktop's own indicator, the portal closes the
session, and the next action says so.

The D-Bus API is the portal's documented one (flatpak.github.io/xdg-desktop-portal): RemoteDesktop version 1
or later, and ScreenCast with window sources.
"""
from __future__ import annotations

import ctypes
import ctypes.util
import os
import secrets
import shutil
import tempfile

BUS, PATH = "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop"
RD, SC = "org.freedesktop.portal.RemoteDesktop", "org.freedesktop.portal.ScreenCast"
REQUEST, SESSION = "org.freedesktop.portal.Request", "org.freedesktop.portal.Session"
KEYBOARD, POINTER = 1, 2  # RemoteDesktop device types
MONITOR, WINDOW = 1, 2  # ScreenCast source types
CURSOR_HIDDEN = 1
BUTTONS = {"left": 0x110, "right": 0x111, "middle": 0x112}  # evdev BTN_LEFT, BTN_RIGHT, BTN_MIDDLE
VERTICAL, HORIZONTAL = 0, 1
ANSWER_S = 180.0  # how long the person has to answer the desktop's dialog
FRAME_S = 8.0  # how long a picture of the window may take


class PortalError(Exception):
    """A code the app understands (helper Refused codes) and a message for the person."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def sender_part(unique_name: str) -> str:
    """The caller's part of a request or session path: its unique bus name without ':' and with '_' for '.'."""
    return unique_name.lstrip(":").replace(".", "_")


def variant(results: dict, key: str, default=None):
    """A value of a portal's a{sv} result: jeepney gives each as (signature, value)."""
    got = results.get(key)
    return got[1] if isinstance(got, tuple) and len(got) == 2 else default


class Portal:
    """A RemoteDesktop session with one shared window. `connect` opens the session bus (with fd passing)."""

    def __init__(self, conn=None):
        from jeepney import DBusAddress, MatchRule, MessageType, new_method_call
        from jeepney.bus_messages import message_bus
        from jeepney.io.blocking import Proxy, open_dbus_connection

        self._addr, self._rule, self._call_factory, self._error = DBusAddress, MatchRule, new_method_call, MessageType.error
        self.conn = conn or open_dbus_connection(bus="SESSION", enable_fds=True)
        self.bus = Proxy(message_bus, self.conn)
        self.sender = sender_part(self.conn.unique_name)
        self.session: str | None = None
        self.stream: int | None = None
        self.size: tuple[int, int] | None = None
        self._closed = None  # the filter that catches the session's Closed signal
        self._fd: int | None = None

    # ------------------------------------------------------------ D-Bus
    def _call(self, iface: str, method: str, sig: str | None, body: tuple, path: str = PATH, timeout: float = 10):
        msg = self._call_factory(self._addr(path, bus_name=BUS, interface=iface), method, sig, body)
        reply = self.conn.send_and_get_reply(msg, timeout=timeout)
        if reply.header.message_type == self._error:
            detail = reply.body[0] if reply.body and isinstance(reply.body[0], str) else ""
            raise PortalError("failed", f"the desktop's portal refused {method}" + (f": {detail[:200]}" if detail else ""))
        return reply.body

    def prop(self, iface: str, name: str, default=None):
        try:
            body = self._call("org.freedesktop.DBus.Properties", "Get", "ss", (iface, name))
        except PortalError:
            return default
        return body[0][1] if body and isinstance(body[0], tuple) else default

    def available(self) -> int:
        """The RemoteDesktop portal's version, 0 when this desktop has none."""
        return int(self.prop(RD, "version", 0) or 0)

    def _request(self, iface: str, method: str, sig: str, args: tuple, options: dict,
                 timeout: float = ANSWER_S) -> dict:
        """A portal call that answers through a Request object's Response signal (the person may be asked)."""
        token = "ael_" + secrets.token_hex(8)
        path = f"{PATH}/request/{self.sender}/{token}"
        rule = self._rule(type="signal", interface=REQUEST, member="Response", path=path)
        with self.conn.filter(rule) as queue:
            self.bus.AddMatch(rule)
            try:
                self._call(iface, method, sig, (*args, {**options, "handle_token": ("s", token)}))
                try:
                    signal = self.conn.recv_until_filtered(queue, timeout=timeout)
                except TimeoutError:
                    try:
                        self._call(REQUEST, "Close", None, (), path=path)
                    except Exception:
                        pass
                    raise PortalError("stopped", "the desktop's dialog had no answer within "
                                                 f"{int(timeout)} seconds") from None
            finally:
                try:
                    self.bus.RemoveMatch(rule)
                except Exception:
                    pass
        response, results = signal.body
        if response == 1:  # the person said no: as Stop (the app ends the session; no second dialog)
            raise PortalError("stopped", "you did not share a window with AEL, so it cannot act on Wayland")
        if response != 0:
            raise PortalError("failed", "the desktop's portal could not start sharing")
        return results

    # ------------------------------------------------------------ the session
    def begin(self) -> dict:
        """Ask the desktop to share one window and allow input. Returns {stream, width, height}."""
        if self.session is not None:
            self.live()
            return self.shared()
        if not self.available():
            raise PortalError("unsupported", "this desktop has no RemoteDesktop portal (xdg-desktop-portal): "
                                             "computer use on Wayland needs one, as GNOME and KDE Plasma have")
        devices = int(self.prop(RD, "AvailableDeviceTypes", 0) or 0)
        sources = int(self.prop(SC, "AvailableSourceTypes", 0) or 0)
        if devices & (KEYBOARD | POINTER) != (KEYBOARD | POINTER):
            raise PortalError("unsupported", "this desktop's portal cannot give AEL a pointer and a keyboard")
        if not sources & WINDOW:
            raise PortalError("unsupported", "this desktop's portal cannot share a single window")
        results = self._request(RD, "CreateSession", "a{sv}", (),
                                {"session_handle_token": ("s", "ael_" + secrets.token_hex(8))})
        session = variant(results, "session_handle")
        if not isinstance(session, str) or not session.startswith(PATH + "/session/"):
            raise PortalError("failed", "the desktop's portal gave no session")
        self.session = session
        rule = self._rule(type="signal", interface=SESSION, member="Closed", path=session)
        self._closed = self.conn.filter(rule, bufsize=4)
        self.bus.AddMatch(rule)
        try:
            self._request(RD, "SelectDevices", "oa{sv}", (session,), {"types": ("u", KEYBOARD | POINTER)})
            options = {"types": ("u", WINDOW), "multiple": ("b", False)}
            if int(self.prop(SC, "AvailableCursorModes", 0) or 0) & CURSOR_HIDDEN:
                options["cursor_mode"] = ("u", CURSOR_HIDDEN)
            self._request(SC, "SelectSources", "oa{sv}", (session,), options)
            started = self._request(RD, "Start", "osa{sv}", (session, ""), {})
            granted = int(variant(started, "devices", 0) or 0)
            streams = variant(started, "streams", []) or []
            if granted & (KEYBOARD | POINTER) != (KEYBOARD | POINTER):
                raise PortalError("stopped", "the desktop did not let AEL use the pointer and the keyboard")
            if len(streams) != 1:
                raise PortalError("permission", "share exactly one window with AEL")
            node, props = streams[0]
            if variant(props, "source_type", WINDOW) != WINDOW:
                raise PortalError("permission", "share one window, not a whole screen: on Wayland AEL sees and acts "
                                                "in the one window you share")
            size = variant(props, "size")
            if not (isinstance(size, tuple) and len(size) == 2 and all(isinstance(v, int) and v > 0 for v in size)):
                raise PortalError("failed", "the desktop's portal did not say how large the shared window is")
        except Exception:
            self.close()
            raise
        self.stream, self.size = int(node), (int(size[0]), int(size[1]))
        return self.shared()

    def shared(self) -> dict:
        return {"stream": self.stream, "width": self.size[0], "height": self.size[1]} if self.size else {}

    def live(self) -> None:
        """Raise when there is no session, or the desktop closed it (its own Stop)."""
        if self.session is None:
            raise PortalError("stopped", "no window is shared with AEL")
        try:
            while True:
                self.conn.recv_messages(timeout=0)  # hands signals that arrived to their filters
        except TimeoutError:
            pass
        if self._closed is not None and self._closed.queue:
            self.session = None
            raise PortalError("stopped", "the window is no longer shared: it was stopped from the desktop")

    def close(self) -> None:
        if self.session is not None:
            try:
                self._call(SESSION, "Close", None, (), path=self.session, timeout=3)
            except Exception:
                pass
        self.session = self.stream = self.size = None
        if self._closed is not None:
            self._closed.close()
            self._closed = None
        if self._fd is not None:
            os.close(self._fd)
            self._fd = None

    # ------------------------------------------------------------ input, in the stream's coordinates
    def motion(self, x: float, y: float) -> None:
        self._call(RD, "NotifyPointerMotionAbsolute", "oa{sv}udd", (self.session, {}, self.stream, float(x), float(y)))

    def button(self, button: str, pressed: bool) -> None:
        self._call(RD, "NotifyPointerButton", "oa{sv}iu", (self.session, {}, BUTTONS[button], 1 if pressed else 0))

    def axis(self, axis: int, steps: int) -> None:
        self._call(RD, "NotifyPointerAxisDiscrete", "oa{sv}ui", (self.session, {}, axis, int(steps)))

    def keysym(self, keysym: int, pressed: bool) -> None:
        self._call(RD, "NotifyKeyboardKeysym", "oa{sv}iu", (self.session, {}, int(keysym), 1 if pressed else 0))

    # ------------------------------------------------------------ the picture
    def pipewire_fd(self) -> int:
        """The PipeWire connection that carries the shared window (kept for the session)."""
        if self._fd is None:
            body = self._call(SC, "OpenPipeWireRemote", "oa{sv}", (self.session, {}))
            self._fd = body[0].to_raw_fd()
        return self._fd


# ---------------------------------------------------------------- GStreamer, for one picture of the stream

GST_STATE_NULL, GST_STATE_PLAYING = 1, 4
GST_MESSAGE_EOS, GST_MESSAGE_ERROR = 1, 2
NEEDED = ("pipewiresrc", "videoconvert", "pngenc", "filesink")
INSTALL = ("screenshots on Wayland need GStreamer with its PipeWire plugin (gstreamer1.0-pipewire on Debian and "
           "Ubuntu, pipewire-gstreamer on Fedora) and its base plugins")


class Gst:
    """libgstreamer through ctypes: a pipeline from a description, run until its end or an error."""

    def __init__(self, lib=None):
        name = lib or ctypes.util.find_library("gstreamer-1.0") or "libgstreamer-1.0.so.0"
        try:
            g = ctypes.CDLL(name)
        except OSError:
            raise PortalError("unsupported", INSTALL) from None
        p, c_int, c_char_p = ctypes.c_void_p, ctypes.c_int, ctypes.c_char_p
        sig = {"gst_init_check": ([p, p, ctypes.POINTER(p)], c_int),
               "gst_parse_launch": ([c_char_p, ctypes.POINTER(p)], p),
               "gst_element_set_state": ([p, c_int], c_int),
               "gst_element_get_bus": ([p], p),
               "gst_bus_timed_pop_filtered": ([p, ctypes.c_uint64, c_int], p),
               "gst_mini_object_unref": ([p], None), "gst_object_unref": ([p], None),
               "gst_element_factory_find": ([c_char_p], p)}
        for fn, (args, res) in sig.items():
            getattr(g, fn).argtypes, getattr(g, fn).restype = args, res
        if not g.gst_init_check(None, None, None):
            raise PortalError("unsupported", "GStreamer did not start: " + INSTALL)
        self.g = g

    def missing(self, names=NEEDED) -> list[str]:
        out = []
        for n in names:
            factory = self.g.gst_element_factory_find(n.encode())
            if factory:
                self.g.gst_object_unref(factory)
            else:
                out.append(n)
        return out

    def run(self, description: str, timeout_s: float) -> None:
        """Run a pipeline until it ends. Raises PortalError("failed") on an error or after `timeout_s`."""
        g = self.g
        err = ctypes.c_void_p()
        pipe = g.gst_parse_launch(description.encode(), ctypes.byref(err))
        if err.value or not pipe:
            if pipe:
                g.gst_object_unref(pipe)
            raise PortalError("failed", "GStreamer could not build the pipeline for a picture of the window")
        bus = g.gst_element_get_bus(pipe)
        try:
            g.gst_element_set_state(pipe, GST_STATE_PLAYING)
            msg = g.gst_bus_timed_pop_filtered(bus, int(timeout_s * 1e9), GST_MESSAGE_EOS | GST_MESSAGE_ERROR)
            if not msg:
                raise PortalError("failed", f"no picture of the shared window came within {timeout_s:g} seconds")
            try:
                # GstMessage: a GstMiniObject (64 bytes on 64-bit Linux), then its type
                kind = ctypes.c_int.from_address(msg + 64).value
                if kind == GST_MESSAGE_ERROR:
                    raise PortalError("failed", "GStreamer could not read the shared window's picture")
            finally:
                g.gst_mini_object_unref(msg)
        finally:
            g.gst_element_set_state(pipe, GST_STATE_NULL)
            g.gst_object_unref(bus)
            g.gst_object_unref(pipe)


def frame_pipeline(fd: int, node: int, out: str) -> str:
    return (f"pipewiresrc fd={int(fd)} path={int(node)} always-copy=true ! videoconvert ! "
            f'pngenc snapshot=true ! filesink location="{out}"')


def grab(portal: Portal, gst: Gst, timeout_s: float = FRAME_S) -> bytes:
    """One PNG of the shared window, through a private temporary folder that is removed after."""
    portal.live()
    missing = gst.missing()
    if missing:
        raise PortalError("unsupported", f"{INSTALL} (missing: {', '.join(missing)})")
    folder = tempfile.mkdtemp(prefix="ael-frame-")
    try:
        out = os.path.join(folder, "frame.png")
        gst.run(frame_pipeline(portal.pipewire_fd(), portal.stream, out), timeout_s)
        try:
            with open(out, "rb") as fh:
                data = fh.read()
        except OSError:
            data = b""
        if not data.startswith(b"\x89PNG"):
            raise PortalError("failed", "GStreamer gave no picture of the shared window")
        return data
    finally:
        shutil.rmtree(folder, ignore_errors=True)
