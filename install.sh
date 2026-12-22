#!/bin/bash
set -eu
cd "$(dirname "$0")"
dest="$HOME/.local/share/openvelocity"
bin="$HOME/.local/bin/openvelocity"
mkdir -p "$dest/build/bin" "$dest/engine" "$HOME/.local/bin"
if [[ -e "$bin" || -L "$bin" ]]; then
  case "$(readlink "$bin" || true)" in
    "$PWD/openvelocity"|"$dest/openvelocity") ;;
    *) echo "Existing command at $bin" >&2; exit 1;;
  esac
fi
if [[ "$(uname)" == Darwin ]]; then
  bash setup-mac.sh
  cp build/bin/{helper,overlay,ax,input} "$dest/build/bin/"
  for helper in capture live; do if [ -x "build/bin/$helper" ]; then cp "build/bin/$helper" "$dest/build/bin/"; fi; done
else
  for c in python3 xrandr xdotool wmctrl import convert identify; do command -v "$c" >/dev/null || { echo "Install $c"; exit 1; }; done
fi
cp openvelocity desktop.py vendor/LICENSE "$dest/"
cp engine/providers.json "$dest/engine/"
if [[ -f windows_backend.py ]]; then cp windows_backend.py "$dest/"; fi
ln -sfn "$dest/openvelocity" "$bin"
"$bin" status
