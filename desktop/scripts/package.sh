#!/bin/bash
set -euo pipefail

if [[ $# -ne 2 || -z "$1" || -z "$2" ]]; then
    printf 'Usage: %s <arm64-executable> <new-output-directory>\n' "$0" >&2
    exit 2
fi

if [[ $(uname -s) != Darwin || $(uname -m) != arm64 ]]; then
    printf 'Packaging requires macOS on Apple silicon.\n' >&2
    exit 1
fi

binary=$1
output_dir=$2
[[ "$binary" == /* ]] || binary="$PWD/$binary"
[[ "$output_dir" == /* ]] || output_dir="$PWD/$output_dir"

if [[ ! -f "$binary" || ! -x "$binary" || $(lipo -archs "$binary") != arm64 ]]; then
    printf 'Expected an executable arm64 Mach-O at %s\n' "$binary" >&2
    exit 1
fi

packaging_dir=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../packaging" && pwd)
# Reserve the destination without accepting or overwriting existing outputs.
mkdir -- "$output_dir"
work_dir=
cleanup() {
    if [[ -n "$work_dir" ]]; then
        rm -rf -- "$work_dir"
    fi
    rmdir -- "$output_dir" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
work_dir=$(mktemp -d "${output_dir%/}/.package.XXXXXX")

image_root="$work_dir/image"
app="$image_root/Hrafn.app"
contents="$app/Contents"
iconset="$work_dir/Hrafn.iconset"
mkdir -p "$contents/MacOS" "$contents/Resources" "$iconset"
cp -X "$binary" "$contents/MacOS/Hrafn"
chmod 755 "$contents/MacOS/Hrafn"
cp -X "$packaging_dir/Info.plist" "$contents/Info.plist"
cp -X "$packaging_dir/../assets/"{OFL.txt,REICON-LICENSE,ELY-LICENSE} "$contents/Resources/"
plutil -lint "$contents/Info.plist"

swift "$packaging_dir/render-icon.swift" "$iconset"
iconutil -c icns "$iconset" -o "$contents/Resources/Hrafn.icns"

codesign --force --sign - "$app"
codesign --verify --strict --verbose=2 "$app"
ln -s /Applications "$image_root/Applications"

image="$work_dir/Hrafn.dmg"
hdiutil create -srcfolder "$image_root" -volname Hrafn -fs HFS+ -format UDZO "$image"
hdiutil verify "$image"

mv "$app" "$image" "$output_dir/"
printf 'Created %s and %s\n' "${output_dir%/}/Hrafn.app" "${output_dir%/}/Hrafn.dmg"
