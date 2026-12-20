#!/bin/sh
# Installs the latest files CLI release build, which then updates itself.
# Usage: curl -fsSL https://github.com/lordbagel42/agent-tools/releases/download/files-cli/install.sh | sh
set -eu

base="${FILES_RELEASE_URL:-https://github.com/lordbagel42/agent-tools/releases/download/files-cli}"
bin="${FILES_INSTALL_DIR:-$HOME/.local/bin}"
data="${XDG_DATA_HOME:-$HOME/.local/share}/agent-tools/files"
link="$bin/files"
# The .mjs name keeps Node from guessing the module type from nearby package.json files.
bundle="$data/files.mjs"

fail() {
  echo "files install: $1" >&2
  exit 1
}

command -v curl >/dev/null 2>&1 || fail "curl is required."
node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1);
' 2>/dev/null || fail "Node.js 22.12 or newer is required."
if [ -e "$link" ] || [ -L "$link" ]; then
  [ "$(readlink "$link" 2>/dev/null)" = "$bundle" ] ||
    fail "$link already exists and is not a files release link; move it aside first."
fi

mkdir -p "$data" "$bin"
tmp="$(mktemp "$data/.files.XXXXXX")"
trap 'rm -f "$tmp" "$tmp.json"' EXIT
curl -fsSL "$base/manifest.json" -o "$tmp.json"
file="$(node -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (!/^files-[0-9a-f]{12}\.mjs$/.test(m.file) || !/^[0-9a-f]{64}$/.test(m.sha256)) process.exit(1);
  console.log(m.file);
' "$tmp.json")" || fail "the release manifest is malformed."
curl -fsSL "$base/$file" -o "$tmp"
node -e '
  const fs = require("fs");
  const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const sum = require("crypto").createHash("sha256").update(fs.readFileSync(process.argv[2])).digest("hex");
  process.exit(sum === m.sha256 ? 0 : 1);
' "$tmp.json" "$tmp" || fail "the download did not match its checksum."

chmod 755 "$tmp"
mv "$tmp" "$bundle"
[ -L "$link" ] || ln -s "$bundle" "$link"
echo "Installed files build $("$link" --version) to $link"
case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH to run files." ;;
esac
