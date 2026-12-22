#!/usr/bin/env python3
"""Publish the noe-brain image: the prepared base image plus the published application.

Docker would unpack the base and compress and upload the whole application for every
commit. This adds the application to the base in the registry itself. The files are
split by how often they change, and a layer whose files did not change is neither
compressed nor uploaded again.

  push-image.py exists IMAGE:TAG
  push-image.py push --base IMAGE:TAG --app DIR --version VERSION --known FILE IMAGE:TAG [IMAGE:TAG...]

The registry sign-in comes from REGISTRY_USER and REGISTRY_PASSWORD. The image keeps the
settings of its base (entry point, user, environment). Two labels help the deployer on
alpha: io.noe.app-layers is the number of layers on top of the base, which only hold
files of /app, and org.opencontainers.image.version is the version.
"""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import fnmatch
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request

OWNER = 1654  # the user noe in the base image
EPOCH = 1577836800  # one fixed file time, so equal files give an equal layer
OCI = 'application/vnd.oci.image.manifest.v1+json'
DOCKER = 'application/vnd.docker.distribution.manifest.v2+json'
INDEXES = ('application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json')
LAYER = {OCI: 'application/vnd.oci.image.layer.v1.tar+gzip',
         DOCKER: 'application/vnd.docker.image.rootfs.diff.tar.gzip'}
# The first group whose pattern matches a path takes the file. The groups that change least come first in the image.
GROUPS = {
    'worker': ('worker/*',),
    'host': ('noe', 'noe.*', 'Noe.Web.*', 'build-version', 'wwwroot/*'),
    'noe': ('Noe.*',),
    'libraries': ('*',),
}
ORDER = ('libraries', 'noe', 'worker', 'host')
# Noe's own static files. The rest of wwwroot comes from packages and changes only with them.
OWN_ASSETS = 'wwwroot/_content/Noe.'
VENDORED = ('/vendor/', '/fonts/')


class RegistryError(Exception):
    pass


class Registry:
    def __init__(self, host, repository):
        self.repository = repository
        local = host.split(':')[0] in ('localhost', '127.0.0.1')
        self.root = f'{"http" if local else "https"}://{host}'
        self.token = None if local else self.sign_in(host)

    def sign_in(self, host):
        query = urllib.parse.urlencode({'service': host, 'scope': f'repository:{self.repository}:pull,push'})
        request = urllib.request.Request(f'{self.root}/token?{query}')
        user, password = os.environ.get('REGISTRY_USER'), os.environ.get('REGISTRY_PASSWORD')
        if user and password:
            request.add_header('Authorization', 'Basic ' + base64.b64encode(f'{user}:{password}'.encode()).decode())
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)['token']

    def request(self, method, url, body=None, headers=None, missing_ok=False, attempts=4):
        """One request, tried again when the registry or the network has a problem."""
        url = urllib.parse.urljoin(f'{self.root}/v2/{self.repository}/', url)
        for attempt in range(attempts):
            request = urllib.request.Request(url, method=method, data=body, headers=headers or {})
            if body is not None and not headers:
                # Python would declare a web form, which GHCR refuses at the end of an upload.
                request.add_header('Content-Type', 'application/octet-stream')
            if self.token and url.startswith(self.root):
                # Not sent along when the registry redirects a download to its storage.
                request.add_unredirected_header('Authorization', 'Bearer ' + self.token)
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    return response.headers, response.read()
            except urllib.error.HTTPError as error:
                if error.code == 404 and missing_ok:
                    return None, None
                problem = f'{method} {url.split("?")[0]}: {error} {error.read(500).decode(errors="replace")}'
                if error.code < 500 and error.code != 429 or attempt == attempts - 1:
                    raise RegistryError(problem) from None
            except OSError as error:
                problem = f'{method} {url.split("?")[0]}: {error}'
                if attempt == attempts - 1:
                    raise RegistryError(problem) from None
            print(f'trying again after {problem}', flush=True)
            time.sleep(1 + attempt * 2)

    def manifest(self, reference, missing_ok=False):
        headers, raw = self.request('GET', f'manifests/{reference}', missing_ok=missing_ok,
                                    headers={'Accept': ', '.join((OCI, DOCKER, *INDEXES))})
        if raw is None:
            return None
        manifest = json.loads(raw)
        kind = manifest.get('mediaType') or headers.get('Content-Type')
        if kind in INDEXES:
            entry = next(m for m in manifest['manifests']
                         if (m.get('platform') or {}).get('os') == 'linux' and m['platform']['architecture'] == 'amd64')
            return self.manifest(entry['digest'])
        return {**manifest, 'mediaType': kind}

    def has_blob(self, digest):
        return self.request('HEAD', f'blobs/{digest}', missing_ok=True)[0] is not None

    def upload(self, digest, data):
        if self.has_blob(digest):
            return False
        for attempt in range(3):
            try:
                headers, _ = self.request('POST', 'blobs/uploads/', b'')
                # The data first and then an empty confirmation, like Docker. Another order can stall for a minute.
                headers, _ = self.request('PATCH', headers['Location'], data, attempts=1)
                location = headers['Location']
                self.request('PUT', location + ('&' if '?' in location else '?')
                             + urllib.parse.urlencode({'digest': digest}), b'', attempts=1)
                return True
            except RegistryError as problem:
                # A broken upload cannot continue. It starts again from the beginning.
                if attempt == 2:
                    raise
                print(f'uploading {digest[:19]} again after {problem}', flush=True)


def sha256(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def group_of(path):
    if path.startswith('wwwroot/_') and (not path.startswith(OWN_ASSETS) or any(part in path for part in VENDORED)):
        return 'libraries'
    return next(name for name, patterns in GROUPS.items() if any(fnmatch.fnmatchcase(path, p) for p in patterns))


def split(app):
    groups = {name: [] for name in ORDER}
    for path in sorted(p for p in app.rglob('*') if p.is_file()):
        groups[group_of(path.relative_to(app).as_posix())].append(path)
    return {name: files for name, files in groups.items() if files}


def pack(app, files):
    """A tar archive of the files below app/. Only their content, names and execute permission count."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w', format=tarfile.PAX_FORMAT) as archive:
        def entry(name):
            info = tarfile.TarInfo(name)
            info.uid = info.gid = OWNER
            info.mtime = EPOCH
            return info
        folders = {parent for path in files for parent in path.relative_to(app).parents}
        for folder in sorted(folders):
            info = entry((Path('app') / folder).as_posix())
            info.type, info.mode = tarfile.DIRTYPE, 0o755
            archive.addfile(info)
        for path in files:
            data = path.read_bytes()
            info = entry((Path('app') / path.relative_to(app)).as_posix())
            info.size, info.mode = len(data), 0o755 if path.stat().st_mode & 0o100 else 0o644
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def compress(data):
    tool = ['pigz', '-n', '-3'] if shutil.which('pigz') else ['gzip', '-n', '-3']
    return subprocess.run(tool, input=data, stdout=subprocess.PIPE, check=True).stdout


def parse(reference):
    name, tag = reference.rsplit(':', 1)
    host, repository = name.split('/', 1)
    return host, repository, tag


def push(args):
    started = time.monotonic()
    targets = [parse(tag) for tag in args.tags]
    host, repository, base_tag = parse(args.base)
    if {(h, r) for h, r, _ in targets} != {(host, repository)}:
        raise SystemExit('the base and every tag must be in the same repository')
    registry = Registry(host, repository)
    app = Path(args.app)
    (app / 'build-version').write_text(args.version + '\n')
    known_file = Path(args.known)
    known = json.loads(known_file.read_text()) if known_file.exists() else {}

    def layer(item):
        name, files = item
        archive = pack(app, files)
        content = sha256(archive)
        entry = known.get(content)
        if entry and registry.has_blob(entry['digest']):
            result = 'unchanged'
        else:
            data = compress(archive)
            entry = {'digest': sha256(data), 'size': len(data)}
            registry.upload(entry['digest'], data)
            result = 'uploaded'
        print(f'{name}: {len(files)} files, {entry["size"] / 1e6:.1f} MB, {result}', flush=True)
        return content, entry

    with ThreadPoolExecutor(8) as pool:
        base = pool.submit(registry.manifest, base_tag)
        layers = list(pool.map(layer, split(app).items()))
        manifest = base.result()
    config = json.loads(registry.request('GET', f'blobs/{manifest["config"]["digest"]}')[1])

    created = dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
    settings = config['config']
    settings['Env'] = [e for e in settings.get('Env', []) if not e.startswith('NOE_BUILD_VERSION=')] \
        + [f'NOE_BUILD_VERSION={args.version}']
    settings['Labels'] = {**(settings.get('Labels') or {}), 'org.opencontainers.image.version': args.version,
                          'io.noe.app-layers': str(len(layers))}
    config['created'] = created
    config['rootfs']['diff_ids'] += [content for content, _ in layers]
    config.setdefault('history', []).extend({'created': created, 'created_by': 'scripts/push-image.py'} for _ in layers)
    data = json.dumps(config, separators=(',', ':')).encode()
    registry.upload(sha256(data), data)
    manifest['config'] = {**manifest['config'], 'digest': sha256(data), 'size': len(data)}
    manifest['layers'] += [{'mediaType': LAYER[manifest['mediaType']], **entry} for _, entry in layers]
    data = json.dumps(manifest, separators=(',', ':')).encode()
    for _, _, tag in targets:
        registry.request('PUT', f'manifests/{tag}', data, {'Content-Type': manifest['mediaType']})
    known_file.parent.mkdir(parents=True, exist_ok=True)
    known_file.write_text(json.dumps(dict(layers)))
    print(f'published {args.tags[0]} as {sha256(data)} in {time.monotonic() - started:.1f}s')


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('exists', help='exit with 0 when the image exists, else with 1').add_argument('image')
    sub = commands.add_parser('push', help='publish the base plus the application')
    sub.add_argument('--base', required=True)
    sub.add_argument('--app', required=True, help='the published application')
    sub.add_argument('--version', required=True)
    sub.add_argument('--known', required=True, help='remembers the layers of the last image')
    sub.add_argument('tags', nargs='+', metavar='IMAGE:TAG')
    args = parser.parse_args()
    if args.command == 'exists':
        host, repository, tag = parse(args.image)
        return 0 if Registry(host, repository).manifest(tag, missing_ok=True) else 1
    try:
        push(args)
    except RegistryError as problem:
        raise SystemExit(str(problem))
    return 0


if __name__ == '__main__':
    sys.exit(main())
