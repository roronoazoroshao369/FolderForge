# UA-021: build inputs only for a disposable GitHub-hosted Linux/amd64 runner.
# Requires trusted BuildKit with built-in Dockerfile syntax >= 1.6. Use an empty
# build context; the image never receives the checkout, a secret, or the engine.
# These are image defaults, NOT isolation: the trusted launcher must enforce
# --network none, --cap-drop ALL, no-new-privileges, read-only root, private
# writable temp/X11, no host sockets/devices, and cleanup of detached children.
# Never launch the fixture on an owner's machine. No test is started by default.

FROM scratch AS inputs
# Ubuntu's CA bundle bootstraps HTTPS without an insecure first apt update.
# SHA256 comes from noble-security/main/amd64 Packages in the snapshot below.
ADD --checksum=sha256:6feae1120bdccd6ed2c8895b965f83868e6d9bbe02ea95a37c1546ac86608364 https://snapshot.ubuntu.com/ubuntu/20261209T000000Z/pool/main/c/ca-certificates/ca-certificates_20261130ubuntu0.24.04.1_all.deb /ca.deb
# https://nodejs.org/dist/v22.24.0/SHASUMS256.txt (Linux x64, tar.xz).
ADD --checksum=sha256:d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2 https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.xz /node.tar.xz

FROM --platform=linux/amd64 docker.io/library/ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486
# Snapshot is midnight UTC after the 8 Dec 2026 updates, newer than the base.
# All three InRelease signatures were verified with Ubuntu archive key
# F6ECB3762474EDA9D21B7022871920D1991BC93C. apt checks signatures plus
# index/package hashes; the digest checks below also reject other signed views.
RUN --mount=type=bind,from=inputs,source=/,target=/mnt/ua021-inputs,ro <<'BUILD'
set -eu
test "$(dpkg --print-architecture)" = amd64 || exit 101
test -s /usr/share/keyrings/ubuntu-archive-keyring.gpg || exit 101
work="$(mktemp -d)" || exit 102
trap 'rm -rf -- "$work"' EXIT
# _apt must be able to read this public bundle for peer verification.
chmod 0755 "$work" || exit 102
dpkg-deb -x /mnt/ua021-inputs/ca.deb "$work/ca" || exit 103
cat "$work"/ca/usr/share/ca-certificates/mozilla/*.crt > "$work/ca.pem" || exit 103
chmod 0644 "$work/ca.pem" || exit 103
snapshot=https://snapshot.ubuntu.com/ubuntu/20261209T000000Z
for suite in noble noble-updates noble-security; do
    printf 'deb [arch=amd64 signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] %s %s main universe\n' "$snapshot" "$suite" || exit 104
done > "$work/sources.list"
apt_snapshot() {
    apt-get -o Dir::Etc::sourcelist="$work/sources.list" -o Dir::Etc::sourceparts=- \
        -o Acquire::https::CaInfo="$work/ca.pem" -o Acquire::https::Verify-Peer=true \
        -o Acquire::https::Verify-Host=true -o Acquire::AllowInsecureRepositories=false \
        -o APT::Get::AllowUnauthenticated=false "$@"
}
rm -rf /var/lib/apt/lists/* || exit 104
apt_snapshot --error-on=any update || exit 105
lists=/var/lib/apt/lists/snapshot.ubuntu.com_ubuntu_20261209T000000Z_dists
printf '%s  %s\n' \
    cdb2f31d809f589719a53c6ad15f255b27569c4059542ada282aaa21b8e164b0 "${lists}_noble_InRelease" \
    14de51af3a507012d67ddacff757837736c750a6c89217b307ab2be50be195f6 "${lists}_noble-updates_InRelease" \
    602adfee29c71602dc18344788e049f985780bc08c460b808a489f2391109092 "${lists}_noble-security_InRelease" | sha256sum -c - || {
    # Diagnose only the failed check; do not retry or change the trusted sources.
    for suite in noble noble-updates noble-security; do
        test -r "${lists}_${suite}_InRelease" || exit 106
    done
    exit 107
}
# Godot's required X11 client libraries, Mesa GLX/EGL software rendering,
# Xvfb cookie authentication and the kernel interface probe. No desktop/server.
export DEBIAN_FRONTEND=noninteractive
apt_snapshot install -y --no-install-recommends \
    iproute2 xvfb xauth x11-xkb-utils libx11-6 libxcursor1 libxext6 libxi6 libxrender1 \
    libgl1 libglx-mesa0 libgl1-mesa-dri libegl1 libegl-mesa0 xz-utils || exit 108
# Only the Node executable is staged, not npm/corepack or the rest of the SDK.
nodebin=/opt/hostedtoolcache/node/22.24.0/x64/bin
install -d -m 0755 "$nodebin" || exit 109
tar -xJOf /mnt/ua021-inputs/node.tar.xz node-v22.24.0-linux-x64/bin/node > "$nodebin/node" || exit 109
chmod 0755 "$nodebin/node" || exit 109
test "$("$nodebin/node" --version)" = v22.24.0 || exit 110
for exe in /usr/bin/Xvfb /usr/bin/xvfb-run /usr/bin/xauth /usr/bin/mcookie /usr/bin/xkbcomp /usr/sbin/ip; do
    test -x "$exe" || {
        case "$exe" in /usr/sbin/ip) exit 112 ;; *) exit 111 ;; esac
    }
done
apt_snapshot purge -y xz-utils || exit 113
rm -rf /var/lib/apt/lists/* || exit 114
rm -f /etc/apt/sources.list /etc/apt/sources.list.d/ubuntu.sources || exit 114
BUILD
# Private temp/HOME and checksum-verified Godot are staged by a trusted launcher.
USER 65532:65532
CMD ["/bin/false"]
