"""`ael doctor`: the machine probe and the hardware tier (docs/DOCTOR.md)."""
from __future__ import annotations

import json
import re
import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest

from ael import doctor
from ael.cli import main
from ael.doctor import (GIB, MIB, Host, Probe, count_core_records, ollama_url, parse_size, parse_vm_stat,
                        pick_tier, probe)

FIXTURES = Path(__file__).parent / "fixtures" / "doctor"
WIN_CLASS = doctor.WIN_DISPLAY_CLASS


def fixture(name: str) -> str:
    return (FIXTURES / name).read_text(encoding="utf-8")


@dataclass
class FakeHost(Host):
    system: str = "linux"
    env: dict = field(default_factory=dict)
    files: dict[str, str] = field(default_factory=dict)
    commands: dict[tuple, str] = field(default_factory=dict)
    tools: dict[str, str] = field(default_factory=dict)
    arch: str = "x86_64"
    kernel: str = "6.8.0"
    mac: str = ""
    win: str = ""
    threads: int | None = 16
    disk: tuple[int, int] | None = (1000 * GIB, 500 * GIB)
    reg: dict[str, dict] = field(default_factory=dict)
    winmem: tuple[int, int] | None = None
    avx2: bool | None = None
    wincores: int | None = None
    servers: dict[str, Any] = field(default_factory=dict)
    ran: list[list[str]] = field(default_factory=list)
    fetched: list[str] = field(default_factory=list)

    def run(self, argv, timeout=5.0):
        self.ran.append(list(argv))
        key = (re.split(r"[\\/]", argv[0])[-1], *argv[1:])
        return self.commands.get(key)

    def read(self, path):
        return self.files.get(path)

    def which(self, name):
        return self.tools.get(name)

    def is_file(self, path):
        return path in self.tools.values() or path in self.files

    def machine(self):
        return self.arch

    def release(self):
        return self.kernel

    def mac_version(self):
        return self.mac

    def win_version(self):
        return self.win

    def cpu_count(self):
        return self.threads

    def disk_usage(self, path):
        return self.disk

    def registry(self, key, names):
        values = self.reg.get(key, {})
        return {n: values[n] for n in names if n in values}

    def registry_subkeys(self, key):
        prefix = key + "\\"
        return sorted({k[len(prefix):].split("\\")[0] for k in self.reg if k.startswith(prefix)})

    def win_memory(self):
        return self.winmem

    def win_avx2(self):
        return self.avx2

    def win_physical_cores(self):
        return self.wincores

    def get_json(self, url, timeout=1.5):
        self.fetched.append(url)
        return self.servers.get(url)


CPUINFO = "".join(
    f"processor\t: {i}\nvendor_id\t: AuthenticAMD\nmodel name\t: AMD Ryzen 9 5900HS with Radeon Graphics\n"
    f"physical id\t: 0\ncore id\t\t: {i // 2}\nflags\t\t: fpu sse sse2 avx avx2 fma\n\n" for i in range(16))
MEMINFO = "MemTotal:       15309212 kB\nMemFree:         1000000 kB\nMemAvailable:   12500000 kB\n"
OS_RELEASE = 'PRETTY_NAME="Ubuntu 24.04.5 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\n'


def linux_host(**kw) -> FakeHost:
    files = {"/proc/cpuinfo": CPUINFO, "/proc/meminfo": MEMINFO, "/etc/os-release": OS_RELEASE}
    files.update(kw.pop("files", {}))
    return FakeHost(system="linux", files=files, **kw)


def mac_host(memsize: int, *, arm: bool = True, profiler: str = "system-profiler-m2pro.json", **kw) -> FakeHost:
    commands = {
        ("sysctl", "-n", "hw.memsize"): f"{memsize}\n",
        ("sysctl", "-n", "machdep.cpu.brand_string"): "Apple M2 Pro\n" if arm else "Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz\n",
        ("sysctl", "-n", "hw.physicalcpu"): "12\n" if arm else "8\n",
        ("sysctl", "-n", "hw.logicalcpu"): "12\n" if arm else "16\n",
        ("vm_stat",): fixture("vm_stat.txt"),
        ("system_profiler", "SPDisplaysDataType", "-json"): fixture(profiler),
    }
    if arm:
        commands[("sysctl", "-n", "hw.optional.arm64")] = "1\n"
    else:
        commands[("sysctl", "-n", "hw.optional.avx2_0")] = "1\n"
    commands.update(kw.pop("commands", {}))
    return FakeHost(system="darwin", arch=kw.pop("arch", "arm64" if arm else "x86_64"), kernel="24.3.0", mac="15.3",
                    commands=commands, **kw)


def win_host(adapters: dict[str, dict], **kw) -> FakeHost:
    reg = {doctor.WIN_CPU_KEY: {"ProcessorNameString": "AMD Ryzen 9 5900HS with Radeon Graphics         "},
           f"{WIN_CLASS}\\Properties": {}}
    for sub, values in adapters.items():
        reg[f"{WIN_CLASS}\\{sub}"] = values
    return FakeHost(system="windows", arch="AMD64", kernel="11", win="10.0.26100", reg=reg,
                    winmem=(16 * GIB - 300 * MIB, 9 * GIB), avx2=True, wincores=8,
                    env={"SystemRoot": r"C:\Windows"}, **kw)


RTX3070 = {"DriverDesc": "NVIDIA GeForce RTX 3070 Laptop GPU", "DriverVersion": "32.0.15.9200",
           "MatchingDeviceId": r"PCI\VEN_10DE&DEV_249D&SUBSYS_0A6A1025",
           "HardwareInformation.qwMemorySize": 8 * GIB,
           "HardwareInformation.MemorySize": (4 * GIB - 1).to_bytes(4, "little")}
RADEON_IGPU = {"DriverDesc": "AMD Radeon(TM) Graphics", "MatchingDeviceId": r"PCI\VEN_1002&DEV_1638",
               "HardwareInformation.MemorySize": 512 * MIB}
BASIC_RENDER = {"DriverDesc": "Microsoft Basic Render Driver", "MatchingDeviceId": r"ROOT\BasicRender"}
BASIC_DISPLAY = {"DriverDesc": "Microsoft Basic Display Adapter", "MatchingDeviceId": r"PCI\VEN_1414&DEV_008C"}
PARSEC = {"DriverDesc": "Parsec Virtual Display Adapter", "MatchingDeviceId": r"Root\Parsec\VDA"}


# ------------------------------------------------------------------------------------ Linux


def test_wsl_with_an_rtx_3070_is_t1():
    host = linux_host(kernel="6.18.58.1-microsoft-standard-WSL2", env={"WSL_DISTRO_NAME": "Ubuntu-24.04",
                      "WAYLAND_DISPLAY": "wayland-0", "DISPLAY": ":0"},
                      tools={"nvidia-smi": "/usr/lib/wsl/lib/nvidia-smi", "docker": "/usr/bin/docker"},
                      commands={("nvidia-smi", "-q", "-x"): fixture("nvidia-smi-rtx3070.xml"),
                                ("docker", "version", "--format", "{{.Server.Version}}"): "29.10.2\n",
                                ("docker", "--version"): "Docker version 29.10.2, build abc\n"})
    report = Probe(host, "/data").run()
    assert report["schema"] == "ael-doctor/1"
    assert report["os"] == {"system": "linux", "arch": "x64", "kernel": "6.18.58.1-microsoft-standard-WSL2",
                            "name": "Ubuntu 24.04.5 LTS", "version": "24.04", "wsl": True}
    assert report["cpu"] == {"model": "AMD Ryzen 9 5900HS with Radeon Graphics", "cores": 8, "threads": 16, "avx2": True}
    assert report["memory"] == {"total_bytes": 15309212 * 1024, "available_bytes": 12500000 * 1024}
    assert report["disk"] == {"path": "/data", "total_bytes": 1000 * GIB, "free_bytes": 500 * GIB}
    [gpu] = report["gpus"]
    assert gpu == {"vendor": "nvidia", "name": "NVIDIA GeForce RTX 3070 Laptop GPU", "vram_bytes": 8 * GIB,
                   "architecture": "Ampere", "driver": "592.00", "cuda": "13.1", "usable": True,
                   "source": "nvidia-smi"}
    assert report["apple"] is None
    assert report["containers"] == {"docker": {"present": True, "running": True, "version": "29.10.2"},
                                    "podman": {"present": False, "version": None}}
    assert report["display"] == {"server": "wayland", "xwayland": True}
    assert report["tier"]["id"] == "T1" and report["tier"]["accelerator"] == "nvidia"
    assert report["tier"]["reason"] == "NVIDIA GeForce RTX 3070 Laptop GPU with 8.0 GB of VRAM"
    assert report["warnings"] == []
    assert any(line.startswith("Tier     T1: NVIDIA GeForce RTX 3070") for line in doctor.describe(report))


def test_nvidia_smi_off_path_in_wsl_is_still_found():
    host = linux_host(files={"/usr/lib/wsl/lib/nvidia-smi": ""},
                      commands={("nvidia-smi", "-q", "-x"): fixture("nvidia-smi-rtx3070.xml")})
    assert Probe(host).run()["tier"]["id"] == "T1"


def test_cpu_only_linux_is_t0_and_warns_about_little_memory_and_disk():
    host = linux_host(files={"/proc/meminfo": "MemTotal: 4000000 kB\nMemAvailable: 2000000 kB\n"},
                      disk=(100 * GIB, 5 * GIB), env={"DISPLAY": ":1"})
    report = Probe(host).run()
    assert report["gpus"] == [] and report["tier"]["id"] == "T0" and report["tier"]["accelerator"] == "cpu"
    assert "no GPU that Ollama can use" in report["tier"]["reason"]
    assert report["display"] == {"server": "x11"}
    assert len(report["warnings"]) == 2
    assert "below the 8 GB" in report["warnings"][0] and "free where the data folder is" in report["warnings"][1]


def test_a_failing_nvidia_smi_is_a_warning_not_a_gpu():
    host = linux_host(tools={"nvidia-smi": "/usr/bin/nvidia-smi"})
    report = Probe(host).run()
    assert report["gpus"] == [] and report["tier"]["id"] == "T0"
    assert "nvidia-smi is installed but did not answer" in report["warnings"][0]


def test_amd_on_linux_through_rocm_smi():
    host = linux_host(tools={"rocm-smi": "/opt/rocm/bin/rocm-smi"},
                      commands={("rocm-smi", "--showproductname", "--showmeminfo", "vram", "--json"):
                                fixture("rocm-smi.json")})
    report = Probe(host).run()
    [gpu] = report["gpus"]
    assert gpu["vendor"] == "amd" and gpu["name"] == "Radeon RX 7800 XT" and gpu["vram_bytes"] == 17163091968
    assert report["tier"]["id"] == "T2" and report["tier"]["accelerator"] == "amd"


def test_headless_linux_has_no_display():
    assert Probe(linux_host()).run()["display"] == {"server": "none"}


# ------------------------------------------------------------------------------------ macOS


def test_apple_silicon_tier_follows_unified_memory():
    report = Probe(mac_host(32 * GIB)).run()
    assert report["os"]["name"] == "macOS" and report["os"]["version"] == "15.3" and report["os"]["arch"] == "arm64"
    assert report["cpu"] == {"model": "Apple M2 Pro", "cores": 12, "threads": 12, "avx2": None}
    assert report["memory"]["available_bytes"] == (12000 + 380000 + 8000 + 2000) * 16384
    assert report["apple"] == {"chip": "Apple M2 Pro", "unified_memory_bytes": 32 * GIB, "metal": "Metal 3",
                               "gpu_cores": 19}
    [gpu] = report["gpus"]
    assert gpu["vendor"] == "apple" and gpu["usable"] and gpu["metal"] == "Metal 3"
    assert report["tier"]["id"] == "T2" and report["tier"]["accelerator"] == "apple"
    assert report["display"] == {"server": "quartz"}
    for memory, tier in ((8 * GIB, "T0"), (16 * GIB, "T1"), (24 * GIB, "T1"), (36 * GIB, "T2"),
                         (64 * GIB, "T3"), (128 * GIB, "T3")):
        assert Probe(mac_host(memory)).run()["tier"]["id"] == tier, memory


def test_intel_mac_runs_models_on_the_cpu():
    report = Probe(mac_host(32 * GIB, arm=False, profiler="system-profiler-intel-mac.json")).run()
    assert report["os"]["arch"] == "x64" and report["cpu"]["avx2"] is True and report["apple"] is None
    assert [g["name"] for g in report["gpus"]] == ["Intel UHD Graphics 630", "AMD Radeon Pro 5500M"]
    assert not any(g["usable"] for g in report["gpus"])
    assert report["gpus"][1]["vram_bytes"] == 8 * GIB and report["gpus"][1]["vendor"] == "amd"
    assert report["tier"]["id"] == "T0"


def test_the_intel_build_under_rosetta_reports_apple_silicon():
    host = mac_host(16 * GIB, arch="x86_64", commands={("sysctl", "-n", "sysctl.proc_translated"): "1\n"})
    report = Probe(host).run()
    assert report["os"]["arch"] == "arm64" and report["os"]["translated"] is True
    assert report["tier"]["id"] == "T1"
    assert any("Rosetta" in w for w in report["warnings"])


# ---------------------------------------------------------------------------------- Windows


def test_windows_reads_vram_from_the_64_bit_registry_value():
    host = win_host({"0000": RADEON_IGPU, "0001": RTX3070, "0002": BASIC_RENDER, "0003": BASIC_DISPLAY,
                     "0004": PARSEC})
    report = Probe(host).run()
    assert report["os"] == {"system": "windows", "arch": "x64", "kernel": "11", "name": "Windows 11",
                            "version": "10.0.26100"}
    assert report["cpu"] == {"model": "AMD Ryzen 9 5900HS with Radeon Graphics", "cores": 8, "threads": 16,
                             "avx2": True}
    assert report["memory"] == {"total_bytes": 16 * GIB - 300 * MIB, "available_bytes": 9 * GIB}
    assert [g["name"] for g in report["gpus"]] == ["AMD Radeon(TM) Graphics", "NVIDIA GeForce RTX 3070 Laptop GPU"]
    amd, nvidia = report["gpus"]
    assert nvidia["vram_bytes"] == 8 * GIB and nvidia["usable"] and nvidia["source"] == "registry qwMemorySize"
    assert amd["vram_bytes"] == 512 * MIB and not amd["usable"] and "ROCm" in amd["note"]
    assert report["tier"]["id"] == "T1" and report["display"] == {"server": "windows"}


def test_windows_without_the_64_bit_value_falls_back_to_the_capped_one():
    old = {k: v for k, v in RTX3070.items() if k != "HardwareInformation.qwMemorySize"}
    report = Probe(win_host({"0000": old})).run()
    [gpu] = report["gpus"]
    assert gpu["vram_bytes"] == 4 * GIB - 1 and "capped" in gpu["source"]
    assert report["tier"]["id"] == "T0"


def test_windows_prefers_nvidia_smi_and_drops_the_registry_duplicate():
    smi = r"C:\Windows\System32\nvidia-smi.exe"
    host = win_host({"0000": RTX3070}, files={smi: ""},
                    commands={("nvidia-smi.exe", "-q", "-x"): fixture("nvidia-smi-rtx3070.xml")})
    report = Probe(host).run()
    [gpu] = report["gpus"]
    assert gpu["source"] == "nvidia-smi" and gpu["cuda"] == "13.1" and report["tier"]["id"] == "T1"


def test_windows_10_and_arm64_naming():
    host = win_host({}, )
    host.win, host.arch = "10.0.19045", "ARM64"
    report = Probe(host).run()
    assert report["os"]["name"] == "Windows 10" and report["os"]["arch"] == "arm64"
    assert report["cpu"]["avx2"] is None


def test_core_records_are_counted_by_relationship():
    record = lambda relationship, size: struct.pack("<II", relationship, size) + b"\0" * (size - 8)  # noqa: E731
    raw = record(0, 48) + record(0, 48) + record(2, 32) + record(0, 48)
    assert count_core_records(raw) == 3
    assert count_core_records(b"") == 0
    assert count_core_records(struct.pack("<II", 0, 0)) == 0  # a zero size stops the walk


# ------------------------------------------------------------------------------- the tiers


@pytest.mark.parametrize("vram_mib,tier", [
    (4096, "T0"), (5631, "T0"), (5632, "T1"), (6144, "T1"), (8192, "T1"), (10240, "T1"), (11264, "T1"),
    (11776, "T2"), (12288, "T2"), (16384, "T2"), (20480, "T2"), (24063, "T2"), (24064, "T3"), (24576, "T3"),
    (49152, "T3"),
])
def test_vram_tiers(vram_mib, tier):
    report = {"gpus": [{"vendor": "nvidia", "name": "GPU", "vram_bytes": vram_mib * MIB, "usable": True}],
              "apple": None, "memory": {"total_bytes": 32 * GIB}}
    assert pick_tier(report)["id"] == tier


def test_the_largest_usable_gpu_decides():
    report = {"gpus": [{"vendor": "intel", "vram_bytes": 64 * GIB, "usable": False},
                       {"vendor": "nvidia", "name": "small", "vram_bytes": 6 * GIB, "usable": True},
                       {"vendor": "nvidia", "name": "big", "vram_bytes": 16 * GIB, "usable": True}],
              "apple": None, "memory": {"total_bytes": 64 * GIB}}
    tier = pick_tier(report)
    assert tier["id"] == "T2" and "big" in tier["reason"]


# ----------------------------------------------------------------------------------- Ollama


def test_ollama_urls_are_loopback_only():
    assert ollama_url("127.0.0.1:11435") == "http://127.0.0.1:11435"
    assert ollama_url("0.0.0.0") == "http://127.0.0.1:11434"
    assert ollama_url(":11500") == "http://127.0.0.1:11500"
    assert ollama_url("http://localhost:8080/") == "http://localhost:8080"
    assert ollama_url("http://[::1]:11434") == "http://[::1]:11434"
    for remote in ("example.com:11434", "http://192.168.1.5:11434", "https://ollama.example.org", "", "ftp://127.0.0.1"):
        assert ollama_url(remote) is None, remote


def test_ollama_servers_on_this_machine_are_listed_and_others_never_contacted():
    host = linux_host(env={"OLLAMA_HOST": "gpu-box.lan:11434"}, tools={"ollama": "/usr/local/bin/ollama"},
                      servers={"http://127.0.0.1:11434/api/version": {"version": "0.40.25"},
                               "http://127.0.0.1:11434/api/tags": {"models": [
                                   {"name": "qwen3:4b", "size": 2497293931, "digest": "359d7dd4bcda"}, {"bad": 1}]},
                               "http://127.0.0.1:20500/api/version": {"version": "0.40.25"},
                               "http://127.0.0.1:20500/api/tags": {"models": []}})
    report = Probe(host, ollama_urls=("127.0.0.1:20500", "http://10.0.0.2:11434")).run()
    ollama = report["ollama"]
    assert ollama["binary"] == "/usr/local/bin/ollama"
    assert ollama["not_probed"] == ["gpu-box.lan:11434", "http://10.0.0.2:11434"]
    assert [(s["url"], s["source"], s["version"]) for s in ollama["servers"]] == [
        ("http://127.0.0.1:11434", "default", "0.40.25"), ("http://127.0.0.1:20500", "asked", "0.40.25")]
    assert ollama["servers"][0]["models"] == [{"name": "qwen3:4b", "size_bytes": 2497293931, "digest": "359d7dd4bcda"}]
    assert all(u.startswith("http://127.0.0.1:") for u in host.fetched)


# ---------------------------------------------------------------------------------- parsers


def test_parsers():
    assert parse_size("8192 MiB") == 8 * GIB and parse_size("8 GB") == 8 * GIB
    assert parse_size("17163091968") == 17163091968 and parse_size("1536 MB") == 1536 * MIB
    assert parse_size("N/A") is None and parse_size(None) is None
    assert parse_vm_stat("no page size here") is None
    assert doctor.parse_nvidia_smi("<not xml") == []
    assert doctor.parse_rocm_smi("[]") == [] and doctor.parse_rocm_smi("{") == []
    assert doctor.parse_system_profiler("{}") == []
    assert doctor.normalize_arch("aarch64") == "arm64" and doctor.normalize_arch("AMD64") == "x64"


def test_disk_is_measured_on_the_nearest_existing_folder(tmp_path):
    missing = tmp_path / "not" / "yet"
    assert doctor.existing_parent(str(missing)) == str(tmp_path)


# ------------------------------------------------------------------------------- real host


def test_the_real_probe_runs_on_this_machine(tmp_path, capsys):
    """Exercises RealHost on whatever OS runs the tests (CI: Linux, Windows, macOS)."""
    report = probe(str(tmp_path), ("http://192.0.2.1:11434",))
    assert report["schema"] == "ael-doctor/1"
    assert report["os"]["system"] in ("linux", "darwin", "windows")
    assert report["os"]["arch"] in ("x64", "arm64")
    assert report["memory"]["total_bytes"] and report["memory"]["total_bytes"] > GIB
    assert report["disk"]["free_bytes"] is not None and report["disk"]["path"] == str(tmp_path)
    assert report["cpu"]["threads"] and report["cpu"]["threads"] >= 1
    assert report["tier"]["id"] in ("T0", "T1", "T2", "T3")
    assert report["ollama"]["not_probed"] == ["http://192.0.2.1:11434"]
    assert main(["doctor", "--json", "--data-dir", str(tmp_path)]) == 0
    assert json.loads(capsys.readouterr().out)["schema"] == "ael-doctor/1"
    assert main(["doctor", "--data-dir", str(tmp_path)]) == 0
    assert "Tier     T" in capsys.readouterr().out
