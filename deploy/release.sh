#!/bin/bash
# Choose only complete releases from the builder's read-only directory. A
# saved selection never provides a path, binary name or arbitrary revision.
ichor_release() {
    local releases=$1 data=$2 track=stable file=current version requested=''
    if [[ -f $data/release-track && ! -L $data/release-track ]]; then
        read -r track requested < "$data/release-track" || true
        [[ $track == stable || $track == nightly ]] || return 1
        if [[ $track == nightly ]]; then file=nightly; fi
    fi
    version=$(cat "$releases/$file" 2>/dev/null) || return 1
    [[ $version =~ ^[a-f0-9]{64}$ && -x $releases/$version/ichor-brain && -d $releases/$version/web ]] || return 1
    if [[ -n $requested || $track == nightly ]]; then
        [[ $(cat "$releases/$version/data-format" 2>/dev/null) == ichor-docs-v1 && -x $releases/$version/ichor-agent ]] || return 1
    fi
    printf '%s\n' "$version"
}
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then ichor_release "$@"; fi
