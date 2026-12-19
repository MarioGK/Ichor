#!/usr/bin/env python3
"""Install published Noe applications and the Linux launcher for the current user."""

import argparse
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile


ASSETS = Path(__file__).resolve().parent
PUBLISH = ASSETS.parents[1] / "artifacts/publish"
LOCAL = Path.home() / ".local"


def install_app(source, destination, command):
    # Keep each .NET apphost next to its own managed and native dependencies.
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as staging:
        staged = Path(staging) / "publish"
        shutil.copytree(source, staged)
        executable = staged / command.name
        executable.chmod(executable.stat().st_mode | 0o100)
        previous = Path(staging) / "previous"
        if destination.exists():
            destination.rename(previous)
        try:
            staged.rename(destination)
        except OSError:
            if previous.exists():
                previous.rename(destination)
            raise

    command.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=command.parent) as staging:
        wrapper = Path(staging) / command.name
        wrapper.write_text(f'#!/bin/sh\nexec {shlex.quote(str(destination / command.name))} "$@"\n')
        wrapper.chmod(0o755)
        wrapper.replace(command)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="Show actions without reading publish trees or writing files")
    parser.add_argument("--bin-dir", type=Path, default=LOCAL / "bin", help="Wrapper directory (default ~/.local/bin)")
    parser.add_argument("--host-publish-dir", type=Path, default=PUBLISH / "Noe.Host/release", help="Publish directory containing noe")
    parser.add_argument("--desktop-publish-dir", type=Path, default=PUBLISH / "Noe.Desktop/release", help="Publish directory containing noe-desktop")
    parser.add_argument("--brain-url", help="Save this URL before checking the desktop shell")
    parser.add_argument("--allow-remote-https", action="store_true", help="Opt in to remote HTTPS for --brain-url")
    args = parser.parse_args()

    bin_dir = args.bin_dir.expanduser().absolute()
    apps = [
        (args.host_publish_dir.expanduser(), LOCAL / "lib/noe/host", bin_dir / "noe"),
        (args.desktop_publish_dir.expanduser(), LOCAL / "lib/noe/desktop", bin_dir / "noe-desktop"),
    ]
    if not args.dry_run:
        for source, destination, command in apps:
            if not (source / command.name).is_file():
                parser.error(f"Missing published executable {source / command.name}")
            if destination.exists() and not (destination / command.name).is_file():
                parser.error(f"Refusing to replace an unrelated directory at {destination}")
            if source.resolve() in destination.resolve().parents:
                parser.error(f"Publish directory {source} contains the installation directory")
            if bin_dir.resolve() == destination.resolve():
                parser.error("--bin-dir must be separate from the installed applications")

    for source, destination, command in apps:
        print(f"Install {source} -> {destination} and wrapper {command}", flush=True)
        if not args.dry_run:
            install_app(source, destination, command)

    for relative in ("applications/noe-desktop.desktop", "icons/hicolor/scalable/apps/noe.svg"):
        path = LOCAL / "share" / relative
        print(f"Install {path}", flush=True)
        if not args.dry_run:
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ASSETS / path.name, path)

    desktop = str(bin_dir / "noe-desktop")
    if args.brain_url is not None:
        flags = ["--allow-remote-https"] if args.allow_remote_https else []
        flags.extend(["--save-url", "--configure-only"])
        print(f"Run {desktop} --url <redacted> {' '.join(flags)}", flush=True)
        if not args.dry_run:
            subprocess.run([desktop, "--url", args.brain_url, *flags], check=True)

    print(f"Run {desktop} --self-check", flush=True)
    if not args.dry_run:
        subprocess.run([desktop, "--self-check"], check=True)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    except OSError as error:
        sys.exit(f"Installation failed: {error}")
