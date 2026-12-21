#!/usr/bin/env python3
"""Read-only release check, using this checkout as the source of truth.

python -I -B scripts/verify-distributions.py --dir PATH [--desktop-only]
Nothing is unpacked, installed, imported from the archives, or executed.
"""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import re
import stat
import struct
import sys
import zipfile
import zlib
from xml.parsers.expat import ExpatError

ROOT = Path(__file__).resolve().parents[1]
WB = "integrations/workbuddy/"
MAC_APP = "鹰谷记录.app/Contents/"
GUIDE = "桌面版使用说明.txt"
MIB = 1024 * 1024
PRIVATE = re.compile(
    r"(?i)(?:[a-z]:[\\/]+(?:users|documents and settings)[\\/]+|/(?:users|home)/[^/\s]+/|"
    r"[\\/]AppData[\\/]|[\\/]\.codex[\\/]|[\\/](?:desktop|downloads|documents)[\\/]|"
    r"\b[A-Z]\d{6}-\d{3,}\b|-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|"
    r"\b(?:sk-[a-z0-9_-]{20,}|gh[pousr]_[a-z0-9]{20,})\b|"
    r"""["']?(?:api[_-]?key|password|access[_-]?token|authorization)["']?\s*[:=]\s*["'][^"'$\r\n]{8,}["'])"""
)


class Invalid(ValueError):
    pass


def require(ok, message):
    if not ok:
        raise Invalid(message)


def source(name, plugin=False):
    file = ROOT / name
    require(file.resolve() == file and file.is_file(), "发行源码缺失或经过链接")
    raw = file.read_bytes()
    if name.endswith(".png"):
        return raw
    encoding = "utf-8-sig" if plugin else "utf-8"
    return raw.decode(encoding).replace("\r\n", "\n").encode()


def runtime_list(plugin):
    # Parse only the three literal allowlists, never evaluate JavaScript.
    text = source("scripts/runtime-files.mjs").decode()
    parts = {}
    for key in ("editorFiles", "workbuddyFiles" if plugin else "desktopFiles"):
        block = re.search(rf"\b{key}\s*=\s*Object\.freeze\(\[(.*?)\]\)", text, re.S)
        require(block, "找不到运行文件清单")
        body = block[1].replace("...editorFiles", "")
        require(not re.sub(r"'[\w./-]+'|[,\s]", "", body), "不识别的运行文件清单格式")
        parts[key] = re.findall(r"'([\w./-]+)'", body)
    names = [name for group in parts.values() for name in group]
    for name in names:
        require(name in {"examples/synthetic-handwriting.png", "launcher/keychain.js"} or
                re.fullmatch(r"(?:src|ui|prompts)/[\w/-]+\.(?:mjs|js|ps1|css|html|md)", name),
                "运行文件清单包含非发行文件")
    require(len(set(names)) == len(names) and "src/app-version.mjs" in names, "运行文件清单无效")
    return names


def layout(plugin, mac):
    """Return a strict archive allowlist, exact sources and executable paths."""
    base = "ineln/" if plugin else MAC_APP + "Resources/" if mac else "鹰谷记录/resources/"
    code = base + ("scripts/" if plugin else "app/")
    runtime = base + "runtime/"
    binaries = ({runtime + arch + "/node": "darwin-" + arch for arch in ("arm64", "x64")}
                if mac else {runtime + "node.exe": "win-x64"})
    modes = set(binaries)
    generated, files = set(), {}
    mac_only = {"src/macos-imaging.js", "src/macos-imaging-check.mjs", "launcher/keychain.js"}
    if not plugin:
        mac_only.add("src/workbuddy-images.mjs")
    for name in runtime_list(plugin):
        if (mac and name.endswith(".ps1")) or (not mac and name in mac_only):
            continue
        files[code + name] = name
    if plugin:
        files["安装说明.txt"] = WB + "distribution/安装说明.txt"
        for item in (".codebuddy-plugin/plugin.json", "README.md", "ai.workbuddy/assets/icon.svg",
                     "skills/ineln/SKILL.md", "scripts/start.mjs"):
            files["ineln/" + item] = WB + "ineln/" + item
        files[code + "binding.mjs"] = WB + "distribution/binding.mjs"
        files[code + "src/personal-workspace.mjs"] = "src/personal-workspace.mjs"
        generated.add("ineln/mcp.json")
        if mac:
            files[runtime + "node"] = WB + "distribution/mac-node.zsh"
            modes.add(runtime + "node")
    elif mac:
        files[GUIDE] = "docs/" + GUIDE
        generated.add(MAC_APP + "MacOS/InELN")
        modes.add(MAC_APP + "MacOS/InELN")
        generated.update({MAC_APP + "Info.plist", base + "InELN.icns"})
    else:
        files["鹰谷记录/" + GUIDE] = "docs/" + GUIDE
        generated.add("鹰谷记录/鹰谷记录.exe")
        modes.add("鹰谷记录/鹰谷记录.exe")
    for name in ("src/desktop.mjs", "ui/desktop.js") if not plugin else ("src/workbuddy-mcp.mjs",):
        require(code + name in files, "缺少启动依赖")
    return files, generated, binaries, modes, runtime + "LICENSE"


def digest(stream):
    hasher = hashlib.sha256()
    for chunk in iter(lambda: stream.read(MIB), b""):
        hasher.update(chunk)
    return hasher.hexdigest()


def pe(data, runtime):
    require(data.startswith(b"MZ"), "缺少 Windows 可执行文件头")
    pos = struct.unpack_from("<I", data, 60)[0]
    require(data[pos:pos + 4] == b"PE\0\0", "Windows PE 头无效")
    machine = struct.unpack_from("<H", data, pos + 4)[0]
    magic = struct.unpack_from("<H", data, pos + 24)[0]
    if runtime:
        require((machine, magic) == (0x8664, 0x20B), "Windows Node 必须为 x64")
    else:
        # The GUI launcher is a managed AnyCPU assembly; Node itself is x64.
        subsystem = struct.unpack_from("<H", data, pos + 24 + 68)[0]
        require((machine, magic) in {(0x14C, 0x10B), (0x8664, 0x20B)} and subsystem == 2,
                "Windows 启动器类型无效")


def verify_runtime(z, item, platform, pins):
    pin = pins["platforms"][platform]
    require(0 < item.file_size == pin["size"] <= 256 * MIB, platform + " 运行时大小不符")
    with z.open(item) as stream:
        header = stream.read(4096)
        if platform == "win-x64":
            pe(header, True)
        else:
            cpu = {"darwin-arm64": 0x100000C, "darwin-x64": 0x1000007}[platform]
            magic, arch, _, kind = struct.unpack_from("<4I", header)
            require((magic, arch, kind) == (0xFEEDFACF, cpu, 2), platform + " Mach-O 架构不符")
        hasher = hashlib.sha256(header)
        for chunk in iter(lambda: stream.read(MIB), b""):
            hasher.update(chunk)
        require(hasher.hexdigest() == pin["sha256"], platform + " 运行时 SHA-256 不符")


def verify_icon(data):
    require(data[:4] == b"icns" and int.from_bytes(data[4:8], "big") == len(data), "ICNS 头无效")
    sizes = dict(icp4=16, ic11=32, icp5=32, ic12=64, ic07=128, ic13=256,
                 ic08=256, ic14=512, ic09=512, ic10=1024)
    at = 8
    while at < len(data):
        key, length = struct.unpack_from(">4sI", data, at)
        size = sizes.pop(key.decode("ascii"), None)
        require(size and 32 < length <= len(data) - at and
                data[at + 8:at + 16] == b"\x89PNG\r\n\x1a\n" and
                struct.unpack_from(">II", data, at + 24) == (size, size), "ICNS 尺寸或图层无效")
        # The in-tree rasterizer emits only these three chunks. A metadata
        # block, trailer or extra payload must never ride along in the icon.
        pos = at + 16
        for expected in (b"IHDR", b"IDAT", b"IEND"):
            n, tag = struct.unpack_from(">I4s", data, pos)
            end = pos + n + 12
            require(tag == expected and end <= at + length and
                    zlib.crc32(data[pos + 4:end - 4]) == struct.unpack_from(">I", data, end - 4)[0],
                    "图标包含非预期数据或校验失败")
            pos = end
        require(pos == at + length, "图标包含额外数据")
        at += length
    require(not sizes, "ICNS 缺少图层")


def verify_mach_launcher(data):
    require(len(data) >= 48 and struct.unpack_from(">II", data) == (0xCAFEBABE, 2),
            "Mac 主入口应为双架构 Mach-O")
    require(not PRIVATE.search(data.decode("latin1")), "Mac 启动器含个人标记")
    end = 48
    for i, (cpu, subtype, runtime) in enumerate(((0x1000007, 3, b"x64"), (0x100000C, 0, b"arm64"))):
        arch, sub, offset, size, scale = struct.unpack_from(">5I", data, 8 + 20 * i)
        require((arch, sub, scale) == (cpu, subtype, 14) and offset == (end + 16383) // 16384 * 16384
                and not any(data[end:offset]) and 32 < size <= MIB and offset + size <= len(data),
                "Mac 主入口的架构或对齐不正确")
        end = offset + size
        image = data[offset:end]
        magic, arch, sub, kind, count, commands, flags, _ = struct.unpack_from("<8I", image)
        require((magic, arch, sub, kind) == (0xFEEDFACF, cpu, subtype, 2) and flags & 0x200000
                and 0 < count <= 128 and commands < len(image) - 32, "Mac 启动器类型不符")
        position, seen = 32, set()
        for _ in range(count):
            require(position + 8 <= 32 + commands, "Mac 程序头截断")
            cmd, length = struct.unpack_from("<II", image, position)
            require(length >= 8 and position + length <= 32 + commands, "Mac 命令尺寸异常")
            load = image[position:position + length]
            if cmd == 0x32:  # LC_BUILD_VERSION
                require(length >= 24 and struct.unpack_from("<II", load, 8) == (1, 0x0D0500),
                        "Mac 启动器最低系统版本不符")
            if cmd == 0xC:  # LC_LOAD_DYLIB
                require(load[24:].split(b"\0")[0] == b"/usr/lib/libSystem.B.dylib", "异常 Mac 动态依赖")
            if cmd == 0x1D:  # Check structure, never treat it as Developer ID or notarization.
                require(length == 16, "无效的 Mac 代码签名结构")
                pos, width = struct.unpack_from("<II", load, 8)
                require(width > 8 and pos + width == len(image) and image[pos:pos + 4] == bytes.fromhex("fade0cc0"),
                        "Mac 代码签名区域无效")
            seen.add(cmd)
            position += length
        require(position == commands + 32 and {0x32, 0xC, 0x80000028} <= seen
                and (not i or 0x1D in seen), "缺少 Mac 入口或加载信息")
        require(all(key in image for key in (b"/Resources/runtime/" + runtime + b"/node", b"/src/desktop.mjs",
                                            b"--self-check", b"/usr/bin/osascript")), "Mac 启动路径不符")
    require(end == len(data), "Mac 启动器有多余数据")


def verify_parts(parts, plugin, mac, version):
    if plugin:
        manifest = json.loads(parts["ineln/.codebuddy-plugin/plugin.json"])
        require((manifest["name"], manifest["version"]) == ("ineln", version), "插件身份或版本不符")
        expected = json.loads(source(WB + "ineln/mcp.json"))
        server = expected["mcpServers"]["ineln"]
        server.update(command="./runtime/node" if mac else "./runtime/node.exe", cwd="./")
        canonical = (json.dumps(expected, ensure_ascii=False, indent=2) + "\n").encode()
        require(server["type"] == "stdio" and server["args"] == [
            "--disable-warning=ExperimentalWarning", "${PLUGIN_ROOT}/scripts/start.mjs"] and
            parts["ineln/mcp.json"] == canonical, "MCP 命令、环境或入口不符")
        require(b"personalWorkspace as boundWorkspace" in parts["ineln/scripts/binding.mjs"],
                "缺少公共工作区入口")
        if mac:
            script = parts["ineln/runtime/node"]
            require(script.startswith(b"#!/bin/zsh -f\n") and len(script) < 4096 and
                    b'exec "$dir/$cpu/node" "$@"' in script, "Mac 插件分流器无效")
    elif mac:
        info = plistlib.loads(parts[MAC_APP + "Info.plist"])
        expected = dict(CFBundleIdentifier="local.ineln.assistant", CFBundleExecutable="InELN",
                        CFBundleDisplayName="鹰谷记录", CFBundlePackageType="APPL",
                        CFBundleIconFile="InELN.icns", LSMinimumSystemVersion="13.5.0",
                        CFBundleShortVersionString=version.partition("-")[0], InELNVersion=version)
        require(all(info.get(k) == v for k, v in expected.items()) and
                re.fullmatch(r"\d+\.\d+\.\d+", info["CFBundleVersion"]), "Mac 应用信息或版本不符")
        verify_icon(parts[MAC_APP + "Resources/InELN.icns"])
        verify_mach_launcher(parts[MAC_APP + "MacOS/InELN"])
    else:
        launcher = parts["鹰谷记录/鹰谷记录.exe"]
        pe(launcher, False)
        wide = launcher.decode("utf-16le", errors="ignore")
        require(version + "\0" in wide and "desktop.mjs" in wide and "node.exe" in wide,
                "Windows 启动器版本或入口不符")
        require(not PRIVATE.search(wide) and not PRIVATE.search(launcher.decode("latin1")),
                "启动器包含个人标记")


def verify(file, plugin, mac, version, pins):
    files, generated, binaries, executables, license_name = layout(plugin, mac)
    expected = set(files) | generated | set(binaries) | {license_name}
    require(stat.S_ISREG(file.lstat().st_mode), "请输入普通 ZIP 文件")
    with zipfile.ZipFile(file) as z:
        items = z.infolist()
        require(not z.comment and len(items) == len(expected) and set(z.namelist()) == expected,
                "文件清单与公开版本不符，可能含私人绑定、缺失或额外文件")
        parts, offset, directory = {}, 0, 22
        for item in items:
            name = item.filename
            mode = 0o100755 if name in executables else 0o100644
            require(item.orig_filename == name and not item.extra and not item.comment and
                    item.flag_bits == 0x800 and item.compress_type == zipfile.ZIP_DEFLATED and
                    item.create_system == 3 and item.external_attr == mode << 16 and
                    item.date_time == (1980, 1, 1, 0, 0, 0) and item.header_offset == offset,
                    "ZIP 编码、权限或目录结构不符 " + name)
            width = len(name.encode())
            offset += 30 + width + item.compress_size
            directory += 46 + width
            if name in binaries:
                verify_runtime(z, item, binaries[name], pins)
                continue
            require(0 < item.file_size <= 8 * MIB, "非运行时文件大小异常 " + name)
            data = z.read(item)
            if name == license_name:
                require(hashlib.sha256(data).hexdigest() == pins["licenseSha256"], "Node 许可不符")
                continue
            if name in files:
                require(data == source(files[name], plugin), "文件内容与当前源码不符 " + name)
            if name != MAC_APP + "MacOS/InELN" and not name.endswith((".exe", ".icns", ".png")):
                require(not PRIVATE.search(data.decode()), "发现个人路径、记录编号或凭据标记 " + name)
            parts[name] = data
        require(offset == z.start_dir and offset + directory == file.stat().st_size,
                "ZIP 含额外数据或目录边界有误")
        verify_parts(parts, plugin, mac, version)
    with file.open("rb") as stream:
        print(f"{digest(stream)}  {file.name}  {len(items)} 个文件")


def main():
    for stream in (sys.stdout, sys.stderr):
        if not stream.isatty():
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="不解压、不执行，检查正式分发包。")
    parser.add_argument("--dir", type=Path, required=True)
    parser.add_argument("--desktop-only", action="store_true")
    args = parser.parse_args()
    version = json.loads(source("package.json"))["version"]
    require(f"export const appVersion = '{version}';" in source("src/app-version.mjs").decode(),
            "项目版本和应用版本不符")
    pins = json.loads(source("scripts/node-runtimes.json"))
    require(re.fullmatch(r"24\.\d+\.\d+", pins["version"]), "Node 版本无效")
    for plugin in ([False] if args.desktop_only else [False, True]):
        for mac in (False, True):
            name = ("WorkBuddy-" if plugin else "") + "鹰谷记录-" + ("macOS" if mac else "Windows-x64") + ".zip"
            try:
                verify(args.dir / name, plugin, mac, version, pins)
            except Invalid as error:
                raise Invalid(name + "  " + str(error)) from None
            except (OSError, ValueError, TypeError, KeyError, zlib.error, struct.error, zipfile.BadZipFile,
                    plistlib.InvalidFileException, ExpatError) as error:
                raise Invalid(name + "  文件无法读取或结构损坏 " + type(error).__name__) from None
    print(f"版本 {version} · Node.js {pins['version']} · 全部通过")


if __name__ == "__main__":
    try:
        main()
    except (Invalid, OSError, ValueError, KeyError) as problem:
        raise SystemExit("验收失败  " + (str(problem) if isinstance(problem, Invalid)
                                    else type(problem).__name__)) from None
