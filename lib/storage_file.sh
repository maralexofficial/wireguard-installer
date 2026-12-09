#!/usr/bin/env bash
# lib/storage_file.sh - file storage backend (the default).
# Source of truth: wg0.conf plus one directory per client under
# $BASE/clients/<name>/ with private.key, public.key and <name>.conf.
# Export profiles live in $BASE/exports/<name>.conf.
# shellcheck shell=bash

file_client_exists() {
    local name="$1"
    [[ -e "$CLIENTS_DIR/$name" ]] || grep -Fqx "# Client: $name" "$WG_CONF" 2>/dev/null
}

file_client_get_public() {
    local name="$1"
    [[ -f "$CLIENTS_DIR/$name/public.key" ]] || return 1
    cat "$CLIENTS_DIR/$name/public.key"
}

file_client_get_private() {
    local name="$1"
    [[ -f "$CLIENTS_DIR/$name/private.key" ]] || return 1
    cat "$CLIENTS_DIR/$name/private.key"
}

file_client_get_ip() {
    local name="$1"
    awk -v target="$name" '
        $0 == "# Client: " target { found=1; next }
        found && /^AllowedIPs = / { split($3, a, "/"); print a[1]; exit }
        found && /^\[/ { exit }
    ' "$WG_CONF" 2>/dev/null
}

file_ip_in_use() {
    local ip="$1" dir name stored_ip
    # Check client directories (the registry in file mode), not only
    # wg0.conf, so a drifted config cannot hand out an IP twice.
    for dir in "$CLIENTS_DIR"/*/; do
        [[ -d "$dir" ]] || continue
        [[ -f "$dir/tunnel-ip" ]] || continue
        stored_ip="$(cat "$dir/tunnel-ip")"
        [[ "$stored_ip" == "$ip" ]] && return 0
    done
    grep -Fq "AllowedIPs = $ip/32" "$WG_CONF" 2>/dev/null
}

# file_peer_list_from_dirs: print "name|ip" for managed clients,
# derived from the client directories. Used by lib/sync.sh, because
# a client being added is not in wg0.conf yet.
file_peer_list_from_dirs() {
    local dir name ip
    for dir in "$CLIENTS_DIR"/*/; do
        [[ -d "$dir" ]] || continue
        name="$(basename "$dir")"
        [[ -f "$dir/tunnel-ip" ]] || continue
        ip="$(cat "$dir/tunnel-ip")"
        printf '%s|%s\n' "$name" "$ip"
    done
}

# file_client_list: print "name|ip" for every managed client, from wg0.conf.
file_client_list() {
    [[ -f "$WG_CONF" ]] || return 0
    awk '
    /^# Client: / { name=substr($0, 11) }
    /^\[Peer\]/ { peer=1; next }
    /^\[/ { peer=0 }
    peer && /^AllowedIPs = / {
        ip=$3
        sub("/32", "", ip)
        if (name == "") name="Unmanaged peer"
        print name "|" ip
        name=""
        peer=0
    }' "$WG_CONF"
}

# file_client_add <name> <ip> <public> <private>: create the client dir
# and keys. The caller (lib/clients.sh) runs lib/sync.sh afterwards,
# which writes wg0.conf and applies the change.
# An empty private key means a device-held key: no private.key file
# is created (never invent one).
file_client_add() {
    local name="$1" ip="$2" public="$3" private="$4" dir="$CLIENTS_DIR/$1"
    mkdir -m 700 "$dir" || return 1
    if [[ -n "$private" ]]; then
        printf '%s\n' "$private" > "$dir/private.key"
    fi
    printf '%s\n' "$public" > "$dir/public.key"
    printf '%s\n' "$ip" > "$dir/tunnel-ip"
    chmod 600 "$dir"/*
}

# file_client_remove <name>: delete the client directory only.
# wg0.conf and the export file are handled by the caller via sync.
file_client_remove() {
    rm -rf "${CLIENTS_DIR:?}/$1"
}

# file_unmanaged_peer_list: print "ip|public_key" for peers in wg0.conf
# that have no "# Client:" marker (hand-created peers). Their private
# key lives only on the device, so only the public key is listed here.
file_unmanaged_peer_list() {
    [[ -f "$WG_CONF" ]] || return 0
    awk '
    /^# Client: / { managed=1; next }
    /^\[Peer\]/ {
        if (in_peer && !skip && pub != "") print ips "|" pub
        in_peer=1; pub=""; ips=""
        if (managed) { skip=1; managed=0 } else { skip=0 }
        next
    }
    /^\[/ {
        if (in_peer && !skip && pub != "") print ips "|" pub
        in_peer=0
        next
    }
    in_peer && !skip && /^PublicKey = / { pub=$3 }
    in_peer && !skip && /^AllowedIPs = / { ips=$3; sub(/\/32$/, "", ips) }
    END {
        if (in_peer && !skip && pub != "") print ips "|" pub
    }' "$WG_CONF"
}

# file_managed_peer_public <name>: public key of a managed client,
# read from wg0.conf (not from the client directory).
file_managed_peer_public() {
    local name="$1"
    [[ -f "$WG_CONF" ]] || return 1
    awk -v target="$name" '
    $0 == "# Client: " target { found=1; next }
    found && /^\[Peer\]/ { in_peer=1; next }
    found && in_peer && /^PublicKey = / { print $3; exit }
    found && /^\[/ && $0 != "[Peer]" { exit }
    ' "$WG_CONF"
}

# file_unmanaged_peers: print "Unmanaged peer|ip" for peers in wg0.conf
# that have no "# Client:" marker, so they are not lost on regeneration.
file_unmanaged_peers() {
    [[ -f "$WG_CONF" ]] || return 0
    awk '
    /^# Client: / { name=substr($0, 11); next }
    /^\[Peer\]/ { peer=1; next }
    /^\[/ { peer=0 }
    peer && /^AllowedIPs = / {
        ip=$3
        sub("/32", "", ip)
        if (name == "") print "Unmanaged peer|" ip
        name=""
        peer=0
    }' "$WG_CONF"
}

# file_unmanaged_blocks: print the raw config blocks of unmanaged peers
# only, so lib/sync.sh can preserve them verbatim when regenerating
# wg0.conf. The [Interface] section is NOT included here; it comes
# from interface_section() in lib/sync.sh.
file_unmanaged_blocks() {
    [[ -f "$WG_CONF" ]] || return 0
    awk '
    /^# Client: / { managed=1; next }
    /^\[Peer\]/ {
        in_peer=1
        if (managed) { skip=1; managed=0 } else { skip=0 }
        if (!skip) print
        next
    }
    /^\[/ { in_peer=0; next }
    in_peer && !skip { print }
    ' "$WG_CONF"
}
