#!/usr/bin/env bash
# Build Hurtle and install it for the current user:
#   ~/.local/bin/{hurtle,hurtle-host,hurtle-cli}, a desktop entry, and the
#   native-messaging host manifest for every Chrome-family / Firefox-family
#   browser config found under $HOME.
#
#   scripts/install.sh            install / update
#   scripts/install.sh --uninstall
#
# With AMO_JWT_ISSUER / AMO_JWT_SECRET in the environment or in .env.local,
# the Firefox build is also signed through AMO (unlisted) into
# extension/dist/hurtle-firefox-<version>.xpi, which installs permanently.
# It doesn't wait for AMO's approval past ~90s: `mise run ext:fetch-signed
# <version>` picks the xpi up later. HURTLE_SIGN=0 skips signing.
#
# The app (v<version> tag, Cargo.toml) and the extension (ext-v<version> tag,
# extension/version.txt) are released separately. When the checkout matches a
# published release of one (its tag, with nothing that goes into that part
# changed since, committed or not), the release's files are downloaded (gh,
# SHA-256 checked) instead: no build, and no AMO submission of an add-on that
# is already signed. HURTLE_BUILD=1 builds both anyway.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
prefix=${PREFIX:-$HOME/.local}
bin=$prefix/bin


if [[ ${1:-} == --uninstall ]]; then
  rm -f "$HOME/.local/share/applications/hurtle.desktop" \
    "$HOME/.local/share/icons/hicolor/128x128/apps/hurtle.png"
  [[ -x $bin/hurtle-host ]] && "$bin/hurtle-host" --unregister | sed 's/^/    /'
  rm -f "$bin/hurtle" "$bin/hurtle-host" "$bin/hurtle-cli"
  echo "Hurtle uninstalled (downloads and ~/.local/share/hurtle were left alone)."
  exit 0
fi

for dep in yt-dlp ffmpeg deno; do
  command -v "$dep" >/dev/null || echo "note: $dep not found; Hurtle fetches it on the first video download (or: pacman -S $dep)"
done

version=$(sed -n 's/^version = "\(.*\)"/\1/p' "$root/Cargo.toml" | head -1)
tag=v$version
extver=$(tr -d '[:space:]' < "$root/extension/version.txt")
# What goes into the binaries, and into the extension. Docs, workflows,
# packaging and these scripts can change after a release without making it
# stale.
build_paths=(. ':(exclude)docs' ':(exclude)*.md' ':(exclude).github' ':(exclude)packaging' ':(exclude)scripts' ':(exclude)extension')
ext_paths=(extension/src extension/chrome-key.txt extension/build.sh extension/version.txt)
# Extension 0.4.3 and older shipped inside the v<version> app releases, before
# extension/version.txt existed and build.sh started reading it.
legacy_ext_paths=(extension/src extension/chrome-key.txt)

# Is this checkout the published <tag>, as far as the given paths go? Says why
# not, returns 1.   published_matches <tag> <path>...
published_matches() {
  local t=$1 at
  shift
  [[ ${HURTLE_BUILD:-0} != 1 ]] || return 1
  command -v gh >/dev/null || { echo "note: gh not found, building from source"; return 1; }
  at=$(git -C "$root" rev-parse -q --verify "$t^{commit}") || return 1
  if ! git -C "$root" diff --quiet "$t" -- "$@" ||
    [[ -n $(git -C "$root" ls-files --others --exclude-standard -- "$@") ]]; then
    echo "==> changes since $t: building from source"
    return 1
  fi
  # The published release was built from a commit with these same files.
  if [[ $(cd "$root" && gh api "repos/{owner}/{repo}/commits/$t" -q .sha 2>/dev/null) != "$at" ]]; then
    echo "==> $t isn't published (or was built from another commit): building from source"
    return 1
  fi
}

release_matches() {
  [[ $(uname -s) == Linux ]] || return 1
  case $(uname -m) in
    x86_64 | amd64) arch=x86_64 ;;
    aarch64 | arm64) arch=aarch64 ;;
    *) return 1 ;;
  esac
  published_matches "$tag" "${build_paths[@]}"
}

# Check every file in $1 against its SHA256SUMS.txt.
verify_sums() {
  local dir=$1 f
  for f in "$dir"/*; do
    f=${f##*/}
    [[ $f == SHA256SUMS.txt ]] && continue
    grep -E "^[0-9a-f]{64}  $f\$" "$dir/SHA256SUMS.txt" | (cd "$dir" && sha256sum -c --quiet --strict -) || {
      echo "error: $f doesn't match the release's SHA256SUMS.txt" >&2
      return 1
    }
  done
}

# Download the app release's files for this machine into $release and unpack
# the binaries.
fetch_release() {
  release=$(mktemp -d)
  local tarball=hurtle-$version-linux-$arch.tar.gz
  echo "==> $tag is published and nothing changed since: downloading it instead of building"
  (cd "$root" && gh release download "$tag" -D "$release" -p SHA256SUMS.txt -p "$tarball") || return 1
  verify_sums "$release" || return 1
  tar -C "$release" -xzf "$release/$tarball"
}

# Pick the published release tag whose extension matches this checkout:
# ext-v<extver> for standalone extension releases, or v<extver> for 0.4.3 and
# older (which shipped inside the app release). Sets exttag on success.
extension_release_matches() {
  if git -C "$root" rev-parse -q --verify "ext-v$extver^{commit}" >/dev/null; then
    exttag=ext-v$extver
    published_matches "$exttag" "${ext_paths[@]}"
  else
    exttag=v$extver
    published_matches "$exttag" "${legacy_ext_paths[@]}"
  fi
}

# True when extension/dist already holds the exact published $extver release
# (not a 4-part local dev build), so an app-only install doesn't touch it.
extension_dist_matches() {
  local dist=$root/extension/dist cv fv
  [[ -f $dist/chrome/manifest.json && -f $dist/firefox/manifest.json ]] || return 1
  cv=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$dist/chrome/manifest.json" 2>/dev/null) || return 1
  fv=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$dist/firefox/manifest.json" 2>/dev/null) || return 1
  [[ $cv == "$extver" && $fv == "$extver" ]] || return 1
  [[ -f $dist/hurtle-firefox-$extver.xpi ]] || return 1
}

# The same for the extension release into $extrelease.
fetch_extension_release() {
  extrelease=$(mktemp -d)
  echo "==> $exttag is published and the extension is unchanged: downloading it instead of building"
  (cd "$root" && gh release download "$exttag" -D "$extrelease" -p SHA256SUMS.txt \
    -p "hurtle-chrome-$extver.zip" -p "hurtle-firefox-$extver.zip" \
    -p "hurtle-firefox-$extver-unsigned.xpi") || return 1
  # Only there when AMO signed it.
  (cd "$root" && gh release download "$exttag" -D "$extrelease" -p "hurtle-firefox-$extver.xpi" 2>/dev/null) || true
  verify_sums "$extrelease"
}

release=""
if release_matches; then
  if ! fetch_release; then
    echo "warning: downloading $tag failed, building from source" >&2
    rm -rf "$release"
    release=""
  fi
fi

exttag=""
extrelease=""
ext_uptodate=0
if extension_release_matches; then
  if extension_dist_matches; then
    echo "==> extension $extver ($exttag) is unchanged and already in extension/dist: skipping"
    ext_uptodate=1
  elif ! fetch_extension_release; then
    echo "warning: downloading $exttag failed, building from source" >&2
    rm -rf "$extrelease"
    extrelease=""
  fi
fi
trap 'rm -rf "$release" "$extrelease"' EXIT

if [[ -n $release ]]; then
  bindir=$release/hurtle-$version-linux-$arch
else
  echo "==> building (release)"
  cargo build --release --manifest-path "$root/Cargo.toml" -p hurtle-app -p hurtle-host -p hurtle-cli
  bindir=$root/target/release
fi

echo "==> installing binaries to $bin"
mkdir -p "$bin"
for b in hurtle hurtle-host hurtle-cli; do
  install -m 755 "$bindir/$b" "$bin/$b"
done

# Hurtle was called Surge until 0.2: remove the old install. The data dir is
# moved on first start; the old host's browser manifests go when hurtle-host
# registers below.
if [[ -e $bin/surge || -e $bin/surge-host ]]; then
  echo "==> removing the old Surge install (quit Surge first if it is running)"
  rm -f "$bin/surge" "$bin/surge-host" "$bin/surge-cli" \
    "$HOME/.local/share/applications/surge.desktop" \
    "$HOME/.local/share/icons/hicolor/128x128/apps/surge.png"
fi

mkdir -p "$HOME/.local/share/applications" "$HOME/.local/share/icons/hicolor/128x128/apps"
install -m 644 "$root/extension/src/icons/icon-128.png" "$HOME/.local/share/icons/hicolor/128x128/apps/hurtle.png"
cat > "$HOME/.local/share/applications/hurtle.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Hurtle
GenericName=Download Manager
Comment=Multi-connection download accelerator
Exec=$bin/hurtle %U
Icon=hurtle
Categories=Network;FileTransfer;P2P;
MimeType=x-scheme-handler/magnet;application/x-bittorrent;
StartupWMClass=hurtle
DESKTOP

echo "==> registering native-messaging host"
"$bin/hurtle-host" --register | sed 's/^/    /'

# The release's extension, unpacked into dist/{chrome,firefox} the way
# build.sh does it: swapped in whole, since browsers load those folders.
install_release_extension() {
  local dist=$root/extension/dist t
  mkdir -p "$dist/.release"
  for t in chrome firefox; do
    rm -rf "$dist/.release/$t"
    python3 -I -m zipfile -e "$extrelease/hurtle-$t-$extver.zip" "$dist/.release/$t"
    if [[ -d $dist/$t ]] && mv --exchange -T "$dist/.release/$t" "$dist/$t" 2>/dev/null; then
      rm -rf "${dist:?}/.release/$t" # now the previous one
    else
      rm -rf "${dist:?}/$t" && mv -T "$dist/.release/$t" "$dist/$t"
    fi
  done
  rmdir "$dist/.release"
  rm -f "$dist"/*.zip "$dist"/*.xpi
  cp "$extrelease"/hurtle-*.zip "$extrelease"/hurtle-firefox-*.xpi "$dist/"
  echo "    the $exttag extension is in extension/dist/{chrome,firefox}"
}

signed=""
pending=""
if [[ $ext_uptodate == 1 ]]; then
  :
elif [[ -n $extrelease ]]; then
  install_release_extension
  # Signed by AMO for the release already: nothing to submit.
  if [[ -f $root/extension/dist/hurtle-firefox-$extver.xpi ]]; then
    signed=$root/extension/dist/hurtle-firefox-$extver.xpi
  fi
else
  "$root/extension/build.sh"

  # Only the two AMO keys are read from .env.local, not the whole file.
  if [[ -f $root/.env.local ]]; then
    for var in AMO_JWT_ISSUER AMO_JWT_SECRET; do
      [[ -n ${!var:-} ]] && continue
      val=$(sed -n "s/^[[:space:]]*\(export[[:space:]]\+\)\?$var=//p" "$root/.env.local" | tail -1)
      val=${val%\"}; val=${val#\"}; val=${val%\'}; val=${val#\'}
      [[ -n $val ]] && export "$var=$val"
    done
  fi
  if [[ ${HURTLE_SIGN:-1} != 0 && -n ${AMO_JWT_ISSUER:-} && -n ${AMO_JWT_SECRET:-} ]]; then
    ver=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$root/extension/dist/firefox/manifest.json")
    echo "==> submitting the Firefox add-on $ver to AMO for signing (unlisted)"
    rm -rf "$root/extension/dist/signed"
    # Don't block on AMO's approval: upload, check for a minute and a half, move on.
    # A re-run in the same quarter hour resubmits the same version, which AMO
    # refuses; the check below still finds the earlier upload.
    mise run ext:submit || echo "warning: upload failed (already submitted?)" >&2
    rm -rf "$root/extension/dist/signed"
    for _ in 1 2 3 4 5 6; do
      sleep 15
      if "$root/scripts/amo-signed.py" "$ver" >/dev/null; then
        signed="$root/extension/dist/hurtle-firefox-$ver.xpi"
        break
      fi
    done
    [[ -n $signed ]] || pending=$ver
  fi
fi

if [[ $ext_uptodate == 1 ]]; then
  echo ""
  echo "Done. Extension $extver is unchanged (already in $root/extension/dist)."
else
  cat <<MSG

Done. Load the extension:
  Chrome/Brave/Edge/Vivaldi: chrome://extensions → Developer mode → Load unpacked → $root/extension/dist/chrome
MSG
  if [[ -n $signed ]]; then
    cat <<MSG
  Firefox/Zen/LibreWolf:     about:addons → ⚙ → Install Add-on From File → $signed
                             (signed; replaces the installed one as an update)
MSG
  elif [[ -n $pending ]]; then
    cat <<MSG
  Firefox/Zen/LibreWolf:     $pending is uploaded and waiting for AMO's approval. Later, run
                               mise run ext:fetch-signed $pending
                             then about:addons → ⚙ → Install Add-on From File → $root/extension/dist/hurtle-firefox-$pending.xpi
MSG
  else
    cat <<MSG
  Firefox:                   about:debugging#/runtime/this-firefox → Load Temporary Add-on → $root/extension/dist/firefox/manifest.json
                             (or put AMO_JWT_ISSUER / AMO_JWT_SECRET in .env.local to get a signed .xpi)
  Zen/LibreWolf (permanent): about:config xpinstall.signatures.required = false,
                             then about:addons → ⚙ → Install Add-on From File → $root/extension/dist/hurtle-firefox-*-unsigned.xpi
MSG
  fi
fi
echo "Then start Hurtle from your launcher or run: hurtle"
