#!/usr/bin/env python3
"""Check that the public address lets through every path the web app needs.

The public proxy forwards only the paths on its list and answers 404 for all others. A page whose scripts are not on the
list looks normal but ignores every click. This check reads the paths from the source, so a new page, asset folder, UI
library or request in a script is covered without a second list, and asks the real proxy about each one.

A path that is not deployed yet still counts as served: the proxy adds a Via header to every answer that comes from Noe,
also to its 404. Only a 404 without that header comes from the proxy itself.

Exit codes: 0 all paths are served, or the public address could not be reached (a warning, so an outage never stops a
release that fixes it); 1 the proxy blocks a path.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "src" / "Noe.Web"
ASSETS = WEB / "wwwroot"

# Paths of the frameworks, which no file in this repository names.
FRAMEWORK = {
    "/_framework/blazor.web.js": "Blazor",
    "/_blazor/negotiate": "Blazor connection",
    "/hubs/noe/negotiate": "live updates",
    # Any library may ship files here, so the whole folder must be open and not only today's libraries.
    "/_content/any-library/check.js": "scripts of UI libraries",
}

# Reachable only on the private address, on purpose. The public address must keep blocking these.
PRIVATE = re.compile(r"^/(auth/(setup|bootstrap|invite)|s|_noe/(?!version$).*)(/|$)")

PAGE = re.compile(r'^@page\s+"([^"]+)"', re.M)
# A quoted absolute path to a request handler or a file, as scripts, markup and C# write it.
LITERAL = re.compile(r"""["'`](/(?:api|cmd|auth|ws|hubs|upload|js|css|fonts|icons|vendor|_content|_noe)/[^"'`\s<>]*)["'`]""")
PLACEHOLDER = re.compile(r"\$?\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}|@\([^)]*\)|@[A-Za-z_][\w.]*")


def sample(path):
    """A concrete path for a route or an interpolated string, without its query."""
    return re.sub(r"/{2,}", "/", PLACEHOLDER.sub("x", path.split("?")[0].split("#")[0]))


def required_paths():
    """Every path the browser asks for, with the place that needs it."""
    paths = dict(FRAMEWORK)

    def add(path, source):
        if not path.endswith("/") and "*" not in path and not PRIVATE.match(path):
            paths.setdefault(path, source)

    # The proxy works with folders, so one file of each folder is enough.
    folders = set()
    for file in sorted(ASSETS.rglob("*")):
        parts = file.relative_to(ASSETS).parts
        if file.is_file() and (len(parts) == 1 or parts[:-1][:2] not in folders):
            folders.add(parts[:-1][:2])
            add("/" + "/".join(parts), str(file.relative_to(ROOT)))

    for file in sorted(WEB.rglob("*.razor")):
        for route in PAGE.findall(file.read_text(encoding="utf-8")):
            add(sample(route), str(file.relative_to(ROOT)))

    sources = [*WEB.glob("Blazor/**/*.razor"), *WEB.glob("Blazor/**/*.cs"),
               *(f for f in ASSETS.glob("**/*.js") if "vendor" not in f.parts and "wterm" not in f.parts)]
    for file in sorted(sources):
        for path in LITERAL.findall(file.read_text(encoding="utf-8")):
            add(sample(path), str(file.relative_to(ROOT)))
    return paths


class KeepRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def ask(base, path, deadline, delay=3):
    """'served', 'blocked', or the reason why the proxy gave no clear answer."""
    opener = urllib.request.build_opener(KeepRedirects)
    reason = "no answer in time"
    while (left := deadline - time.monotonic()) > 0:
        request = urllib.request.Request(base + path, headers={"User-Agent": "noe-public-path-check"})
        try:
            with opener.open(request, timeout=min(10, max(1, left))) as response:
                status, headers = response.status, response.headers
        except urllib.error.HTTPError as error:
            status, headers = error.code, error.headers
            error.close()
        except (OSError, ValueError) as error:
            reason = f"{type(error).__name__}: {error}"
            time.sleep(min(delay, max(0, deadline - time.monotonic())))
            continue
        if headers.get("Via") or 300 <= status < 400:
            return "served"
        if status == 404:
            return "blocked"
        reason = f"HTTP {status} from the proxy"
        time.sleep(min(delay, max(0, deadline - time.monotonic())))
    return reason


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="https://noe.mariogk.com", help="public address (default: %(default)s)")
    parser.add_argument("--seconds", type=int, default=20,
                        help="time for all paths together, so an unreachable address does not hold back a release (default: %(default)s)")
    parser.add_argument("--list", action="store_true", help="print the paths and where they come from, without a request")
    args = parser.parse_args()

    paths = required_paths()
    if args.list:
        for path, source in sorted(paths.items()):
            print(f"{path}  ({source})")
        return 0

    base = args.base.rstrip("/")
    deadline = time.monotonic() + args.seconds
    with ThreadPoolExecutor(6) as pool:
        answers = dict(zip(paths, pool.map(lambda path: ask(base, path, deadline), paths)))

    blocked = sorted(path for path, answer in answers.items() if answer == "blocked")
    unclear = sorted((path, answer) for path, answer in answers.items() if answer not in ("served", "blocked"))
    if unclear:
        print(f"::warning::{len(unclear)} of {len(paths)} paths could not be checked at {base}, for example "
              f"{unclear[0][0]}: {unclear[0][1]}")
    if blocked:
        print(f"::error::The public proxy at {base} blocks {len(blocked)} path(s) that the web app needs:")
        for path in blocked:
            print(f"  {path}  needed by {paths[path]}")
        print("Add them to the @noe list in ops/caddy-edge/Caddyfile of the HomeLab repository and install that file on\n"
              "Alpha, then run this job again. If a path must stay private, add it to PRIVATE in this script.")
        return 1
    print(f"{len(paths) - len(unclear)} of {len(paths)} paths are served at {base}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
