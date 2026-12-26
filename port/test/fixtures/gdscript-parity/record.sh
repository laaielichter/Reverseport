#!/bin/sh
# Renews golden.json with a real Godot 4.8: ./record.sh /path/to/godot
# Works on a copy, because Godot writes its import cache next to the project.
set -e
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$here/." "$work"
"$1" --headless --path "$work" --import
"$1" --headless --fixed-fps 60 --path "$work" -s record.gd
cp "$work/golden.json" "$here/golden.json"
