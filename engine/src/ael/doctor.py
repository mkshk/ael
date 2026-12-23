"""`ael doctor`: what this machine can run (docs/DOCTOR.md; desktop plan, sections 9 and M3).

The probe reports the operating system, CPU, memory, free disk, GPUs, container runtimes, the
display server and any Ollama server already running, then picks a hardware tier, T0 to T3, that
the desktop app's setup wizard sizes its model set to.

What it does to find out, all read-only, with no admin rights:

- reads /proc, /etc/os-release and environment variables on Linux, and the registry on Windows;
- runs `nvidia-smi`, `rocm-smi`, `sysctl`, `vm_stat`, `system_profiler`, `docker` and `podman`
  where they exist, each with a short timeout;
- asks Ollama servers on this machine (loopback addresses only) for their version and models.
  An `OLLAMA_HOST` that names another machine is reported, never contacted.

Everything goes through a `Host`, so tests can stand in for any OS on any OS.
"""
from __future__ import annotations

import json
import os
import platform
import re
import shutil
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

SCHEMA = "ael-doctor/1"
GIB = 1024 ** 3
MIB = 1024 ** 2

# Tier floors (desktop plan, section 9). Discrete GPUs by VRAM: T1 6–8 GB, T2 12–16 GB, T3 24 GB+.
# Cards report a little under their marketing size, so each floor sits half a GiB below it. Cards
# between two rows (10 and 11 GB) stay in the lower one. Apple Silicon by unified memory: T1 16 GB,
# T2 32 GB, T3 64 GB.
VRAM_FLOORS = ((3, int(23.5 * GIB)), (2, int(11.5 * GIB)), (1, int(5.5 * GIB)))
UNIFIED_FLOORS = ((3, 64 * GIB), (2, 32 * GIB), (1, 16 * GIB))
MIN_RAM = 8 * GIB  # the smallest models want this much (T0)
LOW_DISK = 20 * GIB

TIERS = {
    "T0": "CPU only, or a GPU too small for local models",
    "T1": "NVIDIA or AMD with 6–11 GB, or Apple Silicon with 16–31 GB",
    "T2": "NVIDIA or AMD with 12–23 GB, or Apple Silicon with 32–63 GB",
    "T3": "NVIDIA or AMD with 24 GB or more, or Apple Silicon with 64 GB or more",
}

DEFAULT_OLLAMA = "http://127.0.0.1:11434"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}

# Display adapters on Windows: one registry key per adapter under this class.
WIN_DISPLAY_CLASS = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"
WIN_CPU_KEY = r"HARDWARE\DESCRIPTION\System\CentralProcessor\0"
PCI_VENDORS = {"10de": "nvidia", "1002": "amd", "1022": "amd", "8086": "intel", "106b": "apple", "1414": "microsoft"}
PF_AVX2_INSTRUCTIONS_AVAILABLE = 40  # winnt.h


# ---------------------------------------------------------------------------------------- host


class Host:
    """The machine as the probe sees it. RealHost asks the OS; tests use a fake."""

    system: str  # "linux", "darwin" or "windows"
    env: Mapping[str, str]

    def run(self, argv: list[str], timeout: float = 5.0) -> str | None:
        """stdout of a command that exited 0, or None (missing, failed or timed out)."""
        raise NotImplementedError

    def read(self, path: str) -> str | None:
        raise NotImplementedError

    def which(self, name: str) -> str | None:
        raise NotImplementedError

    def is_file(self, path: str) -> bool:
        raise NotImplementedError

    def machine(self) -> str:
        raise NotImplementedError

    def release(self) -> str:
        raise NotImplementedError

    def mac_version(self) -> str:
        raise NotImplementedError

    def win_version(self) -> str:
        """The Windows version string, such as 10.0.26100."""
        raise NotImplementedError

    def cpu_count(self) -> int | None:
        raise NotImplementedError

    def disk_usage(self, path: str) -> tuple[int, int] | None:
        """(total, free) bytes for the file system holding path."""
        raise NotImplementedError

    def registry(self, key: str, names: tuple[str, ...]) -> dict[str, Any]:
        """Values under HKEY_LOCAL_MACHINE\\key; missing names are left out (Windows only)."""
        return {}

    def registry_subkeys(self, key: str) -> list[str]:
        return []

    def win_memory(self) -> tuple[int, int] | None:
        """(total, available) physical memory in bytes (Windows only)."""
        return None

    def win_avx2(self) -> bool | None:
        return None

    def win_physical_cores(self) -> int | None:
        return None

    def get_json(self, url: str, timeout: float = 1.5) -> Any | None:
        """GET a JSON document from a loopback server; None if it does not answer."""
        raise NotImplementedError


def _no_window() -> int:
    # Console tools started from the GUI app would flash a console window on Windows.
    return getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


class RealHost(Host):
    def __init__(self, env: Mapping[str, str] | None = None):
        self.env = dict(os.environ if env is None else env)
        self.system = {"win32": "windows", "darwin": "darwin"}.get(sys.platform, "linux")
        # No proxies: the probe talks to loopback servers only, and a proxy must never see that.
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def run(self, argv: list[str], timeout: float = 5.0) -> str | None:
        env = {**self.env, "LC_ALL": "C", "LANG": "C"}
        try:
            done = subprocess.run(argv, capture_output=True, timeout=timeout, env=env, stdin=subprocess.DEVNULL,
                                  creationflags=_no_window(), check=False)
        except (OSError, subprocess.SubprocessError, ValueError):
            return None
        if done.returncode != 0:
            return None
        return done.stdout.decode("utf-8", "replace")

    def read(self, path: str) -> str | None:
        try:
            return Path(path).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None

    def which(self, name: str) -> str | None:
        return shutil.which(name, path=self.env.get("PATH"))

    def is_file(self, path: str) -> bool:
        return os.path.isfile(path)

    def machine(self) -> str:
        return platform.machine()

    def release(self) -> str:
        return platform.release()

    def mac_version(self) -> str:
        return platform.mac_ver()[0]

    def win_version(self) -> str:
        return platform.version()

    def cpu_count(self) -> int | None:
        return os.cpu_count()

    def disk_usage(self, path: str) -> tuple[int, int] | None:
        try:
            usage = shutil.disk_usage(path)
        except OSError:
            return None
        return usage.total, usage.free

    def registry(self, key: str, names: tuple[str, ...]) -> dict[str, Any]:
        try:
            import winreg
        except ImportError:
            return {}
        out: dict[str, Any] = {}
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key) as handle:
                for name in names:
                    try:
                        out[name] = winreg.QueryValueEx(handle, name)[0]
                    except OSError:
                        pass
        except OSError:
            return {}
        return out

    def registry_subkeys(self, key: str) -> list[str]:
        try:
            import winreg
        except ImportError:
            return []
        names: list[str] = []
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key) as handle:
                index = 0
                while True:
                    try:
                        names.append(winreg.EnumKey(handle, index))
                    except OSError:
                        break
                    index += 1
        except OSError:
            return []
        return names

    def win_memory(self) -> tuple[int, int] | None:
        try:
            import ctypes
            from ctypes import wintypes

            class MemoryStatusEx(ctypes.Structure):
                _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

            status = MemoryStatusEx()
            status.dwLength = ctypes.sizeof(MemoryStatusEx)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):  # type: ignore[attr-defined]
                return None
            return int(status.ullTotalPhys), int(status.ullAvailPhys)
        except (ImportError, AttributeError, OSError):
            return None

    def win_avx2(self) -> bool | None:
        try:
            import ctypes

            return bool(ctypes.windll.kernel32.IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE))  # type: ignore[attr-defined]
        except (ImportError, AttributeError, OSError):
            return None

    def win_physical_cores(self) -> int | None:
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
            relation_processor_core = 0
            length = wintypes.DWORD(0)
            kernel32.GetLogicalProcessorInformationEx(relation_processor_core, None, ctypes.byref(length))
            if not length.value:
                return None
            buffer = ctypes.create_string_buffer(length.value)
            if not kernel32.GetLogicalProcessorInformationEx(relation_processor_core, buffer, ctypes.byref(length)):
                return None
            return count_core_records(buffer.raw[:length.value]) or None
        except (ImportError, AttributeError, OSError):
            return None

    def get_json(self, url: str, timeout: float = 1.5) -> Any | None:
        request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "ael-doctor"})
        try:
            with self._opener.open(request, timeout=timeout) as response:
                return json.loads(response.read(4 * MIB).decode("utf-8"))
        except (OSError, ValueError, urllib.error.URLError):
            return None


def count_core_records(raw: bytes) -> int:
    """Processor-core records in a GetLogicalProcessorInformationEx buffer (each starts with
    Relationship and Size, two DWORDs)."""
    count, offset = 0, 0
    while offset + 8 <= len(raw):
        relationship, size = struct.unpack_from("<II", raw, offset)
        if size <= 0:
            break
        if relationship == 0:
            count += 1
        offset += size
    return count


# ---------------------------------------------------------------------------------- the probe


@dataclass
class Probe:
    host: Host
    data_dir: str | None = None
    ollama_urls: tuple[str, ...] = ()
    warnings: list[str] = field(default_factory=list)

    def run(self) -> dict:
        started = time.monotonic()
        os_info = self.os_info()
        cpu = self.cpu(os_info)
        memory = self.memory()
        gpus, apple = self.gpus(os_info, cpu, memory)
        report = {
            "schema": SCHEMA,
            "os": os_info,
            "cpu": cpu,
            "memory": memory,
            "disk": self.disk(),
            "gpus": gpus,
            "apple": apple,
            "containers": self.containers(),
            "display": self.display(),
            "ollama": self.ollama(),
        }
        report["tier"] = pick_tier(report)
        self.check(report)
        report["warnings"] = self.warnings
        report["took_ms"] = round((time.monotonic() - started) * 1000)
        return report

    # ------------------------------------------------------------------ operating system

    def os_info(self) -> dict:
        host = self.host
        arch = normalize_arch(host.machine())
        info: dict[str, Any] = {"system": host.system, "arch": arch, "kernel": host.release()}
        if host.system == "linux":
            fields = parse_os_release(host.read("/etc/os-release") or "")
            info["name"] = fields.get("PRETTY_NAME") or fields.get("NAME") or "Linux"
            info["version"] = fields.get("VERSION_ID")
            info["wsl"] = "microsoft" in info["kernel"].lower() or bool(host.env.get("WSL_DISTRO_NAME"))
        elif host.system == "darwin":
            info["name"] = "macOS"
            info["version"] = host.mac_version() or None
            # An x64 build of the engine on Apple Silicon runs under Rosetta and sees x86_64.
            if sysctl(host, "hw.optional.arm64") == "1":
                info["arch"] = "arm64"
            if sysctl(host, "sysctl.proc_translated") == "1":
                info["translated"] = True
        else:
            version = host.win_version()
            build = _int(version.split(".")[2]) if version.count(".") >= 2 else None
            info["name"] = "Windows 11" if build and build >= 22000 else "Windows 10" if build else "Windows"
            info["version"] = version or None
        return info

    # ----------------------------------------------------------------------------- CPU

    def cpu(self, os_info: dict) -> dict:
        host = self.host
        threads = host.cpu_count()
        if host.system == "linux":
            text = host.read("/proc/cpuinfo") or ""
            model, cores, flags = parse_cpuinfo(text)
            avx2 = ("avx2" in flags) if flags else None
            cores = cores or threads
        elif host.system == "darwin":
            model = sysctl(host, "machdep.cpu.brand_string")
            cores = _int(sysctl(host, "hw.physicalcpu"))
            threads = _int(sysctl(host, "hw.logicalcpu")) or threads
            avx2 = (sysctl(host, "hw.optional.avx2_0") == "1") if os_info["arch"] == "x64" else None
        else:
            model = host.registry(WIN_CPU_KEY, ("ProcessorNameString",)).get("ProcessorNameString")
            cores = host.win_physical_cores()
            avx2 = host.win_avx2() if os_info["arch"] == "x64" else None
        return {"model": model.strip() if isinstance(model, str) else None, "cores": cores, "threads": threads,
                "avx2": avx2}

    # --------------------------------------------------------------------------- memory

    def memory(self) -> dict:
        host = self.host
        total = available = None
        if host.system == "linux":
            info = parse_meminfo(host.read("/proc/meminfo") or "")
            total, available = info.get("MemTotal"), info.get("MemAvailable")
        elif host.system == "darwin":
            total = _int(sysctl(host, "hw.memsize"))
            available = parse_vm_stat(host.run(["vm_stat"]) or "")
        else:
            found = host.win_memory()
            if found:
                total, available = found
        return {"total_bytes": total, "available_bytes": available}

    # ----------------------------------------------------------------------------- disk

    def disk(self) -> dict:
        target = self.data_dir or self.host.env.get("AEL_DATA_DIR") or os.getcwd()
        probe = existing_parent(target)
        usage = self.host.disk_usage(probe) if probe else None
        out: dict[str, Any] = {"path": target, "total_bytes": None, "free_bytes": None}
        if usage:
            out["total_bytes"], out["free_bytes"] = usage
        return out

    # ----------------------------------------------------------------------------- GPUs

    def gpus(self, os_info: dict, cpu: dict, memory: dict) -> tuple[list[dict], dict | None]:
        host = self.host
        gpus = self.nvidia()
        apple = None
        if host.system == "linux":
            gpus += self.rocm()
        elif host.system == "darwin":
            apple, others = self.mac_gpus(os_info, cpu, memory)
            gpus += others
        else:
            found = self.windows_adapters()
            if any(g["vendor"] == "nvidia" for g in gpus):
                found = [g for g in found if g["vendor"] != "nvidia"]  # nvidia-smi already said more
            gpus += found
        return gpus, apple

    def nvidia(self) -> list[dict]:
        host = self.host
        candidates = [host.which("nvidia-smi")]
        if host.system == "linux":
            candidates.append("/usr/lib/wsl/lib/nvidia-smi")  # WSL 2 keeps it off PATH in some shells
        elif host.system == "windows":
            root = host.env.get("SystemRoot", r"C:\Windows")
            candidates += [rf"{root}\System32\nvidia-smi.exe",
                           r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe"]
        tool = next((c for c in candidates if c and host.is_file(c)), None)
        if not tool:
            return []
        xml = host.run([tool, "-q", "-x"], timeout=10)
        if not xml:
            self.warnings.append("nvidia-smi is installed but did not answer; NVIDIA GPUs are not counted")
            return []
        return parse_nvidia_smi(xml)

    def rocm(self) -> list[dict]:
        tool = self.host.which("rocm-smi")
        if not tool:
            return []
        out = self.host.run([tool, "--showproductname", "--showmeminfo", "vram", "--json"], timeout=10)
        return parse_rocm_smi(out) if out else []

    def mac_gpus(self, os_info: dict, cpu: dict, memory: dict) -> tuple[dict | None, list[dict]]:
        profile = self.host.run(["system_profiler", "SPDisplaysDataType", "-json"], timeout=15)
        displays = parse_system_profiler(profile) if profile else []
        if os_info["arch"] == "arm64":
            chip = cpu.get("model") or "Apple Silicon"
            first = displays[0] if displays else {}
            apple = {"chip": chip, "unified_memory_bytes": memory.get("total_bytes"),
                     "metal": first.get("metal"), "gpu_cores": first.get("cores")}
            gpu = {"vendor": "apple", "name": first.get("name") or chip, "vram_bytes": None,
                   "unified_memory_bytes": memory.get("total_bytes"), "metal": first.get("metal"),
                   "cores": first.get("cores"), "usable": True, "source": "system_profiler"}
            return apple, [gpu]
        # Intel Macs: Ollama runs on the CPU there, whatever the GPU.
        others = [{"vendor": d.get("vendor") or "unknown", "name": d.get("name"), "vram_bytes": d.get("vram_bytes"),
                   "metal": d.get("metal"), "usable": False, "note": "Ollama runs on the CPU on Intel Macs",
                   "source": "system_profiler"} for d in displays]
        return None, others

    def windows_adapters(self) -> list[dict]:
        host = self.host
        adapters = []
        for sub in host.registry_subkeys(WIN_DISPLAY_CLASS):
            if not re.fullmatch(r"\d{4}", sub):
                continue
            values = host.registry(rf"{WIN_DISPLAY_CLASS}\{sub}", (
                "DriverDesc", "MatchingDeviceId", "DriverVersion", "HardwareInformation.qwMemorySize",
                "HardwareInformation.MemorySize"))
            gpu = windows_adapter(values)
            if gpu:
                adapters.append(gpu)
        return adapters

    # ------------------------------------------------------------------------ containers

    def containers(self) -> dict:
        host = self.host
        out: dict[str, Any] = {}
        docker = host.which("docker")
        if docker:
            server = host.run([docker, "version", "--format", "{{.Server.Version}}"], timeout=8)
            client = host.run([docker, "--version"], timeout=5)
            out["docker"] = {"present": True, "running": bool(server and server.strip()),
                             "version": (server.strip() if server and server.strip() else _version_in(client))}
        else:
            out["docker"] = {"present": False, "running": False, "version": None}
        podman = host.which("podman")
        if podman:
            out["podman"] = {"present": True, "version": _version_in(host.run([podman, "--version"], timeout=5))}
        else:
            out["podman"] = {"present": False, "version": None}
        return out

    # --------------------------------------------------------------------------- display

    def display(self) -> dict:
        host = self.host
        if host.system == "darwin":
            return {"server": "quartz"}
        if host.system == "windows":
            return {"server": "windows"}
        env = host.env
        session = (env.get("XDG_SESSION_TYPE") or "").lower()
        wayland = bool(env.get("WAYLAND_DISPLAY")) or session == "wayland"
        x11 = bool(env.get("DISPLAY")) or session == "x11"
        if wayland:
            return {"server": "wayland", "xwayland": x11}
        return {"server": "x11" if x11 else "none"}

    # ---------------------------------------------------------------------------- Ollama

    def ollama(self) -> dict:
        host = self.host
        seen: list[str] = []
        sources: list[tuple[str, str]] = []
        remote: list[str] = []
        configured = host.env.get("OLLAMA_HOST")
        if configured:
            url = ollama_url(configured)
            if url is None:
                remote.append(configured)
            else:
                sources.append((url, "OLLAMA_HOST"))
        sources.append((DEFAULT_OLLAMA, "default"))
        for given in self.ollama_urls:
            url = ollama_url(given)
            if url is None:
                remote.append(given)
            else:
                sources.append((url, "asked"))
        servers = []
        for url, source in sources:
            if url in seen:
                continue
            seen.append(url)
            version = host.get_json(f"{url}/api/version")
            if not isinstance(version, dict):
                continue
            tags = host.get_json(f"{url}/api/tags", timeout=3)
            models = []
            if isinstance(tags, dict) and isinstance(tags.get("models"), list):
                for m in tags["models"]:
                    if isinstance(m, dict) and isinstance(m.get("name"), str):
                        models.append({"name": m["name"], "size_bytes": m.get("size"), "digest": m.get("digest")})
            servers.append({"url": url, "source": source, "version": version.get("version"), "models": models})
        return {"binary": host.which("ollama"), "servers": servers, "not_probed": remote}

    # ---------------------------------------------------------------------------- checks

    def check(self, report: dict) -> None:
        total = report["memory"].get("total_bytes")
        if total is not None and total < MIN_RAM - GIB // 2:
            self.warnings.append(f"{gb(total)} of memory is below the 8 GB the smallest local models need")
        free = report["disk"].get("free_bytes")
        if free is not None and free < LOW_DISK:
            self.warnings.append(f"only {gb(free)} free where the data folder is; models need 5–30 GB")
        if report["os"]["arch"] == "x64" and report["cpu"].get("avx2") is False:
            self.warnings.append("the CPU has no AVX2, so models that run on the CPU will be slow")
        if report["os"].get("translated"):
            self.warnings.append("this is the Intel build running under Rosetta; the Apple Silicon build is faster")


# ------------------------------------------------------------------------------- the tier


def pick_tier(report: dict) -> dict:
    """The hardware tier (plan section 9) and why."""
    usable = [g for g in report.get("gpus", []) if g.get("usable")]
    apple = report.get("apple")
    if apple and apple.get("unified_memory_bytes"):
        memory = apple["unified_memory_bytes"]
        level = next((lvl for lvl, floor in UNIFIED_FLOORS if memory >= floor), 0)
        name = apple.get("chip") or "Apple Silicon"
        reason = f"{name} with {gb(memory)} of unified memory"
        return _tier(level, "apple", memory, reason)
    discrete = [g for g in usable if g.get("vram_bytes")]
    if discrete:
        best = max(discrete, key=lambda g: g["vram_bytes"])
        level = next((lvl for lvl, floor in VRAM_FLOORS if best["vram_bytes"] >= floor), 0)
        reason = f"{best.get('name') or best['vendor']} with {gb(best['vram_bytes'])} of VRAM"
        if level == 0:
            reason += ", too little for the T1 models, so they run on the CPU"
        return _tier(level, best["vendor"], best["vram_bytes"], reason)
    memory = report.get("memory", {}).get("total_bytes")
    reason = "no GPU that Ollama can use, so models run on the CPU"
    if memory:
        reason += f" with {gb(memory)} of memory"
    return _tier(0, "cpu", memory, reason)


def _tier(level: int, accelerator: str, memory: int | None, reason: str) -> dict:
    tier = f"T{level}"
    return {"id": tier, "level": level, "accelerator": accelerator, "memory_bytes": memory,
            "reason": reason, "describe": TIERS[tier]}


# ---------------------------------------------------------------------------------- parsers


def normalize_arch(machine: str) -> str:
    m = machine.lower()
    if m in ("x86_64", "amd64", "x64", "i686", "i386", "x86"):
        return "x64" if m in ("x86_64", "amd64", "x64") else "x86"
    if m in ("arm64", "aarch64", "armv8l", "arm64e"):
        return "arm64"
    return m or "unknown"


def parse_os_release(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        key, sep, value = line.partition("=")
        if sep and key.strip():
            out[key.strip()] = value.strip().strip('"').strip("'")
    return out


def parse_cpuinfo(text: str) -> tuple[str | None, int | None, set[str]]:
    """Model name, physical cores and CPU flags from /proc/cpuinfo."""
    model = None
    flags: set[str] = set()
    cores: set[tuple[str, str]] = set()
    physical = core = None
    for line in text.splitlines() + [""]:
        key, _, value = line.partition(":")
        key, value = key.strip(), value.strip()
        if not key:
            if physical is not None and core is not None:
                cores.add((physical, core))
            physical = core = None
            continue
        if key in ("model name", "Model", "Hardware") and model is None and value:
            model = value
        elif key in ("flags", "Features") and not flags:
            flags = set(value.split())
        elif key == "physical id":
            physical = value
        elif key == "core id":
            core = value
    return model, (len(cores) or None), flags


def parse_meminfo(text: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for line in text.splitlines():
        match = re.match(r"(\w+):\s+(\d+)\s*kB", line)
        if match:
            out[match.group(1)] = int(match.group(2)) * 1024
    return out


def parse_vm_stat(text: str) -> int | None:
    """Free plus reclaimable memory from macOS `vm_stat`."""
    size = re.search(r"page size of (\d+) bytes", text)
    if not size:
        return None
    pages = {}
    for line in text.splitlines():
        match = re.match(r'"?([^:"]+)"?:\s+(\d+)\.', line)
        if match:
            pages[match.group(1).strip()] = int(match.group(2))
    free = sum(pages.get(k, 0) for k in ("Pages free", "Pages inactive", "Pages speculative", "Pages purgeable"))
    return free * int(size.group(1)) if pages else None


def parse_size(text: str | None) -> int | None:
    """'8192 MiB', '8 GB', '17163091968' → bytes."""
    if not text:
        return None
    match = re.match(r"\s*([\d.]+)\s*([KMGT]i?B)?\s*$", text.strip(), re.IGNORECASE)
    if not match:
        return None
    number = float(match.group(1))
    unit = (match.group(2) or "B").upper().replace("IB", "B")
    scale = {"B": 1, "KB": 1024, "MB": MIB, "GB": GIB, "TB": GIB * 1024}[unit]
    return int(number * scale)


def parse_nvidia_smi(xml: str) -> list[dict]:
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return []
    driver = _text(root.find("driver_version"))
    cuda = _text(root.find("cuda_version"))
    gpus = []
    for gpu in root.findall("gpu"):
        gpus.append({
            "vendor": "nvidia",
            "name": _text(gpu.find("product_name")),
            "vram_bytes": parse_size(_text(gpu.find("fb_memory_usage/total"))),
            "architecture": _text(gpu.find("product_architecture")),
            "driver": driver,
            "cuda": cuda,
            "usable": True,
            "source": "nvidia-smi",
        })
    return gpus


def parse_rocm_smi(text: str) -> list[dict]:
    try:
        data = json.loads(text)
    except ValueError:
        return []
    gpus = []
    if not isinstance(data, dict):
        return []
    for card, values in sorted(data.items()):
        if not card.lower().startswith("card") or not isinstance(values, dict):
            continue
        lowered = {k.lower(): v for k, v in values.items()}
        name = next((lowered[k] for k in ("card series", "marketing name", "card model") if lowered.get(k)), None)
        vram = next((v for k, v in lowered.items() if "vram total memory" in k), None)
        gpus.append({"vendor": "amd", "name": name, "vram_bytes": parse_size(str(vram)) if vram else None,
                     "usable": True, "source": "rocm-smi"})
    return gpus


def parse_system_profiler(text: str) -> list[dict]:
    try:
        data = json.loads(text)
    except ValueError:
        return []
    out = []
    for item in data.get("SPDisplaysDataType", []) if isinstance(data, dict) else []:
        if not isinstance(item, dict):
            continue
        metal = item.get("spdisplays_mtlgpufamilysupport") or item.get("spdisplays_metal")
        if isinstance(metal, str):
            metal = metal.replace("spdisplays_", "").replace("metal", "Metal ").strip()
        vendor = str(item.get("spdisplays_vendor") or "").lower()
        out.append({
            "name": item.get("sppci_model") or item.get("_name"),
            "vendor": "apple" if "apple" in vendor else "amd" if "amd" in vendor or "ati" in vendor
                      else "intel" if "intel" in vendor else "nvidia" if "nvidia" in vendor else None,
            "vram_bytes": parse_size(item.get("spdisplays_vram") or item.get("spdisplays_vram_shared")),
            "metal": metal,
            "cores": _int(item.get("sppci_cores")),
        })
    return out


def windows_adapter(values: dict[str, Any]) -> dict | None:
    """One display adapter from its registry values; None for software and virtual adapters."""
    device = str(values.get("MatchingDeviceId") or "").lower()
    match = re.search(r"ven_([0-9a-f]{4})", device)
    if not match:
        return None  # not a PCI device: remote-desktop, virtual and indirect display drivers
    vendor = PCI_VENDORS.get(match.group(1), "unknown")
    if vendor == "microsoft":
        return None  # Microsoft Basic Display Adapter / Render Driver
    vram = values.get("HardwareInformation.qwMemorySize")
    source = "registry qwMemorySize"
    if not isinstance(vram, int):
        # The 32-bit value caps at 4 GB, so it only stands in when the 64-bit one is missing.
        legacy = values.get("HardwareInformation.MemorySize")
        if isinstance(legacy, bytes) and legacy:
            legacy = int.from_bytes(legacy[:8], "little")
        vram = legacy if isinstance(legacy, int) else None
        source = "registry MemorySize (capped at 4 GB)"
    usable = vendor == "nvidia"
    gpu: dict[str, Any] = {"vendor": vendor, "name": values.get("DriverDesc"), "vram_bytes": vram or None,
                           "driver": values.get("DriverVersion"), "usable": usable, "source": source}
    if vendor == "amd":
        gpu["note"] = "Ollama needs its separate ROCm package for AMD GPUs on Windows; AEL does not install it yet"
    elif vendor == "intel":
        gpu["note"] = "Ollama does not use Intel GPUs"
    return gpu


def sysctl(host: Host, name: str) -> str | None:
    out = host.run(["sysctl", "-n", name], timeout=3)
    return out.strip() if out and out.strip() else None


def ollama_url(value: str) -> str | None:
    """A loopback base URL from an OLLAMA_HOST-style value, or None for another machine."""
    raw = value.strip()
    if not raw:
        return None
    if "://" not in raw:
        raw = "http://" + raw
    try:
        parsed = urllib.parse.urlsplit(raw)
        port = parsed.port or (443 if parsed.scheme == "https" else 11434)
    except ValueError:
        return None
    hostname = (parsed.hostname or "127.0.0.1").lower()
    if hostname in ("0.0.0.0", "::", ""):
        hostname = "127.0.0.1"  # listening everywhere includes loopback
    if hostname not in LOOPBACK or parsed.scheme not in ("http", "https"):
        return None
    shown = f"[{hostname}]" if ":" in hostname else hostname
    return f"{parsed.scheme}://{shown}:{port}"


def existing_parent(path: str) -> str | None:
    current = Path(path).expanduser()
    for candidate in (current, *current.parents):
        if candidate.exists():
            return str(candidate)
    return None


def gb(n: int | None) -> str:
    if n is None:
        return "unknown"
    return f"{n / GIB:.1f} GB"


def _text(node: ET.Element | None) -> str | None:
    if node is None or node.text is None:
        return None
    text = node.text.strip()
    return None if text in ("", "N/A") else text


def _int(value: Any) -> int | None:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return None


def _version_in(text: str | None) -> str | None:
    if not text:
        return None
    match = re.search(r"(\d+\.\d+(?:\.\d+)?)", text)
    return match.group(1) if match else None


# ------------------------------------------------------------------------------- reporting


def probe(data_dir: str | None = None, ollama_urls: tuple[str, ...] = (), host: Host | None = None) -> dict:
    return Probe(host or RealHost(), data_dir, tuple(ollama_urls)).run()


def describe(report: dict) -> list[str]:
    """The report as short lines for people (`ael doctor` without --json)."""
    o, c, m, d = report["os"], report["cpu"], report["memory"], report["disk"]
    system = f"{o.get('name')}"
    if o.get("version") and o["system"] != "windows" and o.get("version") not in str(o.get("name")):
        system += f" {o['version']}"
    if o.get("wsl"):
        system += " (WSL)"
    system += f", {o['arch']}"
    if o["system"] == "windows" and o.get("version"):
        system += f", build {o['version']}"
    lines = [f"System   {system}"]
    cpu = c.get("model") or "unknown CPU"
    parts = [f"{c['cores']} cores" if c.get("cores") else None, f"{c['threads']} threads" if c.get("threads") else None]
    if c.get("avx2") is True:
        parts.append("AVX2")
    elif c.get("avx2") is False:
        parts.append("no AVX2")
    lines.append(f"CPU      {cpu}" + (f": {', '.join(p for p in parts if p)}" if any(parts) else ""))
    memory = f"Memory   {gb(m.get('total_bytes'))} total"
    if m.get("available_bytes") is not None:
        memory += f", {gb(m['available_bytes'])} available"
    lines.append(memory)
    lines.append(f"Disk     {gb(d.get('free_bytes'))} free of {gb(d.get('total_bytes'))} at {d['path']}")
    if not report["gpus"]:
        lines.append("GPU      none found")
    for g in report["gpus"]:
        bits = []
        if g.get("vram_bytes"):
            bits.append(f"{gb(g['vram_bytes'])} VRAM")
        if g.get("unified_memory_bytes"):
            bits.append(f"{gb(g['unified_memory_bytes'])} unified memory")
        if g.get("metal"):
            bits.append(str(g["metal"]))
        if g.get("driver"):
            bits.append(f"driver {g['driver']}")
        if g.get("cuda"):
            bits.append(f"CUDA {g['cuda']}")
        if not g.get("usable"):
            bits.append(f"not used: {g.get('note') or 'Ollama cannot use it'}")
        lines.append(f"GPU      {g.get('name') or g['vendor']}" + (f": {', '.join(bits)}" if bits else ""))
    docker = report["containers"]["docker"]
    lines.append("Docker   " + (("running" if docker["running"] else "installed, not running")
                                + (f", {docker['version']}" if docker.get("version") else "")
                                if docker["present"] else "not found"))
    podman = report["containers"]["podman"]
    lines.append("Podman   " + ((podman.get("version") or "installed") if podman["present"] else "not found"))
    display = report["display"]
    shown = {"wayland": "Wayland", "x11": "X11", "quartz": "macOS", "windows": "Windows", "none": "none"}
    text = shown.get(display["server"], display["server"])
    if display.get("xwayland"):
        text += " (with X11 apps through XWayland)"
    lines.append(f"Display  {text}")
    ollama = report["ollama"]
    if not ollama["servers"]:
        lines.append("Ollama   no server running" + (f"; installed at {ollama['binary']}" if ollama["binary"] else ""))
    for s in ollama["servers"]:
        lines.append(f"Ollama   {s.get('version') or '?'} at {s['url']}: {len(s['models'])} models")
    for value in ollama["not_probed"]:
        lines.append(f"Ollama   {value} is another machine; not contacted")
    tier = report["tier"]
    lines.append(f"Tier     {tier['id']}: {tier['reason']} ({tier['describe']})")
    for warning in report["warnings"]:
        lines.append(f"Warning  {warning}")
    return lines
