#!/bin/bash
set -eu
dest="$HOME/.local/share/openvelocity"
bin="$HOME/.local/bin/openvelocity"
[[ "$(readlink "$bin")" == "$dest/openvelocity" ]] || exit 1
"$bin" stop
for cli in codex claude kiro-cli agy; do
  if command -v "$cli" >/dev/null; then
    case "$cli" in
      claude) claude mcp remove --scope user openvelocity ;;
      kiro-cli) kiro-cli mcp remove --scope global --name openvelocity ;;
      *) "$cli" mcp remove openvelocity ;;
    esac || echo "Check $cli registration manually"
  fi
done
python3 - <<'PY'
import pathlib,json
p=pathlib.Path.home()/'.config/opencode/opencode.json'
if p.exists():
 c=json.loads(p.read_text())
 servers=c.get('mcp',{}).get('servers',{})
 if servers.get('openvelocity',{}).get('command')==[str(pathlib.Path.home()/'.local/bin/openvelocity'),'mcp']:
  del servers['openvelocity']
  if not servers and set(c)=={'$schema','mcp'} and set(c['mcp'])=={'servers'}: p.unlink()
  else: p.write_text(json.dumps(c,indent=2)+'\n')
PY
unlink "$bin"
rm -f "$dest"/{desktop.py,openvelocity,windows_backend.py,LICENSE,build/bin/helper,build/bin/overlay}
echo 'Restart CLI sessions. Source, Homebrew cliclick and config backup retained.'
