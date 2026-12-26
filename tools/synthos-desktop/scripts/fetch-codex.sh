#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=0.172.0
target=aarch64-apple-darwin
dest="$PWD/resources/codex"
binary="$dest/$target/bin/codex"
# The darwin-arm64 optional dependency is an npm alias of this platform release.
# Both hashes below are pinned from its npm dist metadata.
sha1=f0fe17fb19a9a329498af13c37a291eda990fdb0
integrity=B239wE7pGeOmjylfqLymDIwuL4QgQR7pQZc5phHpZ3t8UVkno9AS3dNPEprm7AzZHw3kf2I6Uf+uOFfjGegELQ==
if [[ -x "$binary" && -x "$dest/$target/bin/codex-code-mode-host" && -x "$dest/$target/codex-path/rg" && -f "$dest/$target/codex-package.json" && -f "$dest/LICENSE" && -f "$dest/NOTICE" && -f "$dest/.integrity" && "$(cat "$dest/.integrity")" == "$integrity" ]]; then
  echo "$binary"
  exit 0
fi
mkdir -p resources
stage=$(mktemp -d "$PWD/resources/.codex-fetch.XXXXXX")
trap 'rm -rf "$stage"' EXIT
archive="$stage/platform.tgz"
curl -fLsS --retry 3 "https://registry.npmjs.org/@openai/codex/-/codex-$version-darwin-arm64.tgz" -o "$archive"
node - "$archive" "$sha1" "$integrity" <<'NODE'
const fs = require('node:fs');
const crypto = require('node:crypto');
const [file, expectedSha1, expectedIntegrity] = process.argv.slice(2);
const sha1 = crypto.createHash('sha1');
const sha512 = crypto.createHash('sha512');
const bytes = fs.createReadStream(file);
bytes.on('data', chunk => { sha1.update(chunk); sha512.update(chunk); });
bytes.on('end', () => {
  if (sha1.digest('hex') !== expectedSha1 || sha512.digest('base64') !== expectedIntegrity) {
    console.error('Codex tarball integrity mismatch');
    process.exitCode = 1;
  }
});
NODE
mkdir "$stage/install"
tar -xzf "$archive" -C "$stage/install" --strip-components 2 "package/vendor/$target"
for name in LICENSE NOTICE; do
  curl -fLsS --retry 3 "https://raw.githubusercontent.com/openai/codex/rust-v$version/$name" -o "$stage/install/$name"
done
(cd "$stage/install" && shasum -a 256 -c <<'HASHES'
d17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc  LICENSE
9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915  NOTICE
HASHES
)
"$stage/install/$target/bin/codex" --version | grep -Fx "codex-cli $version"
printf '%s\n' "$integrity" > "$stage/install/.integrity"
rm -rf "$dest"
mv "$stage/install" "$dest"
echo "$binary"
