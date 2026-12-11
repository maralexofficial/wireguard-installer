#!/usr/bin/env bash
# lib/migrate.sh - `wireguard migrate`: migrate a v1
# wireguard-installer installation (the original monolithic script)
# to the Phase 1 layout. Moved here from scripts/migrate.sh in
# 0.2.2: migration is a CLI subcommand now, not a standalone
# script — the standalone script and its one-liner are gone.
# Sourced by bin/wireguard; migrate_cmd() is dispatched BEFORE
# load_config, because migration CREATES installer.conf (a host
# that still needs migrating has none yet).
#
# v1 layout, verified live on node1 2026-12-09:
#   <base>/wg0.conf with [Interface] Address/ListenPort/PrivateKey and
#   hand-made peers. Peers are NOT marked "# Client: <name>"; they
#   carry a plain comment such as "# Samsung Galaxy S22" or "# Laptop"
#   directly above [Peer]. Client directories are
#   <base>/clients/<name>/{private.key, public.key, *.conf} — the
#   profile file may be named client.conf (android-s22) or
#   <name>.conf (laptop). There is no installer.conf and no
#   tunnel-ip file. exports/ may be empty.
#   <base>/backups/ may hold old wg0.conf copies: they are NEVER read
#   as clients, only the current wg0.conf is. A separate
#   server_private.key / server_public.key, when present, is only a
#   hint: the PrivateKey from wg0.conf is always the truth for the
#   server key, and those files are never overwritten.
#   <base>/wg-client.sh is the v1 script file: reference only, never
#   touched.
#
# What migration does:
#   - full backup of the whole base dir first (never the backup dir
#     itself), then writes <base>/installer.conf (key=value data),
#     creates clients/<name>/tunnel-ip, fixes permissions (700/600),
#     and generates missing export profiles.
#   - the server PrivateKey is PRESERVED, never regenerated.
#   - a peer whose public.key does not match wg0.conf is skipped and
#     reported; no new key pair is ever generated for it.
#   - hand-made peers with a matching client directory (matched by
#     public key) are adopted AUTOMATICALLY under the directory name:
#     their comment line in wg0.conf is rewritten to
#     "# Client: <name>", with the original comment preserved as an
#     extra line directly below the marker (the list parser ignores
#     plain comment lines). A peer with no matching directory stays
#     unmanaged and verbatim, unless it is adopted with
#     --adopt <ip>=<name> (or interactively): then it is migrated
#     with name + tunnel IP + public key from wg0.conf and NO
#     private key (device-held key, export is a template), and its
#     comment line is rewritten the same way. Rewriting a comment
#     line is the ONLY change migration makes to wg0.conf, and only
#     for adopted peers — peers, keys, IPs and extra AllowedIPs are
#     never touched. A later `wireguard sync` rebuilds peer blocks from
#     storage and drops the preserved original comment line.
#   - WireGuard is NOT restarted by default, so running tunnels keep
#     working. Use --restart explicitly to restart after validation.
#   - extra AllowedIPs from a client's own profile are preserved
#     verbatim in clients/<name>/allowed-ips and used for the export
#     profile. Migration migrates EVERYTHING as-is, with no
#     exceptions: nothing is ever removed or dropped.
#
# Flow: when run interactively with no --dry-run/--yes flags, the
# dry-run preview runs FIRST (prints only, changes nothing), then
# ONE question asks whether to migrate for real (default: no).
# --dry-run alone prints the preview and exits 0. --yes migrates
# for real without asking. Without a terminal and without --yes,
# the command aborts safely instead of changing a live WireGuard
# installation blindly. --force, --adopt, --check and --restart
# work as before.
# On success it prints the next step: verify the adopted clients
# with `wireguard list` / `wireguard clients`.
#
# Must run as root (the eduardo account on node1 cannot even read
# /etc/wireguard). WG_SKIP_ROOT_CHECK=1 skips the check (tests only).
# shellcheck shell=bash

migrate_usage() {
    cat <<EOF
Usage:
  wireguard migrate [options]

Migrate a v1 installation in <base> to the Phase 1 layout
(wireguard-installer ${VERSION:-0.2.22}).

Options:
  --base <path>          Base install path (default: /etc/wireguard)
  --interface <name>     WireGuard interface (default: wg0)
  --endpoint <host:port> Public endpoint for clients (default: auto-detected)
  --dns <ip>             DNS server for clients (default: 1.1.1.1)
  --adopt <ip>=<name>    Adopt an unmanaged peer as a managed client
                         (repeatable; name + IP + public key from wg0.conf,
                          no private key is generated)
  --regenerate-exports   Regenerate export profiles even if they exist
  --restart              Restart WireGuard after validation (default: no restart)
  --force                Migrate again even if installer.conf exists
  --dry-run, --check     Print what would change, write nothing
  --yes                  Skip the confirmation prompt
  --help                 Show this help
EOF
}


# slugify <text>: "Samsung Galaxy S22" -> "samsung-galaxy-s22".
slugify() {
    printf '%s' "$1" | tr '[:upper:]' '[:lower:]' \
        | sed -e 's/[^a-z0-9]/-/g' -e 's/-\+/-/g' -e 's/^-//' -e 's/-$//'
}

# parse_peers: one line per [Peer] block in the current wg0.conf:
# "comment|public_key|allowed_ips". comment is the "# ... " line
# directly above [Peer] without the leading "# ", or empty.
# Only the current wg0.conf is read — never anything in backups/.
# The comment is snapshotted when the [Peer] block starts
# (peer_comment): printing it only at the end of the block would
# attribute the NEXT peer's comment line to this peer, because the
# comment line is read before the block ends.
parse_peers() {
    awk '
    /^# / { comment=substr($0, 3); next }
    /^\[Peer\]/ {
        if (in_peer && pub != "") print peer_comment "|" pub "|" ips
        in_peer=1; pub=""; ips=""; peer_comment=comment; comment=""; next
    }
    /^\[/ {
        if (in_peer && pub != "") print peer_comment "|" pub "|" ips
        in_peer=0; comment=""; next
    }
    in_peer && /^PublicKey = / { pub=$3 }
    in_peer && /^AllowedIPs = / { ips=$3 }
    END {
        if (in_peer && pub != "") print peer_comment "|" pub "|" ips
    }' "$WG_CONF"
}

# find_dir_by_public <public_key>: client directory name whose
# public.key matches, or empty.
find_dir_by_public() {
    local dir name stored
    for dir in "$CLIENTS_DIR"/*/; do
        [[ -d "$dir" ]] || continue
        [[ -f "$dir/public.key" ]] || continue
        stored="$(tr -d '[:space:]' < "$dir/public.key")"
        if [[ "$stored" == "$1" ]]; then
            name="$(basename "$dir")"
            printf '%s\n' "$name"
            return 0
        fi
    done
    return 1
}

# client_profile_allowed_ips <dir>: AllowedIPs from the client's own
# profile file (client.conf or <name>.conf), or empty.
client_profile_allowed_ips() {
    local dir="$1" f
    for f in "$dir"/*.conf; do
        [[ -f "$f" ]] || continue
        awk '
        /^\[Peer\]/ { in_peer=1; next }
        /^\[/ { in_peer=0 }
        in_peer && /^AllowedIPs = / { sub(/^AllowedIPs = */, ""); print; exit }
        ' "$f" && return 0
    done
    return 1
}

detect_public_ip() {
    local ip=""
    if command -v curl >/dev/null 2>&1; then
        ip="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
    fi
    printf '%s' "$ip"
}

# backup_base: copy the whole base dir (except backups/ itself) to
# <base>/backups/migration-<timestamp>/. Prints the backup path.
backup_base() {
    local stamp backup_dir entry
    stamp="$(date +%Y%m%d-%H%M%S)"
    backup_dir="$BACKUPS_DIR/migration-$stamp"
    mkdir -p "$backup_dir"
    for entry in "$BASE"/* "$BASE"/.[!.]*; do
        [[ -e "$entry" ]] || continue
        [[ "$entry" == "$BACKUPS_DIR" ]] && continue
        cp -a "$entry" "$backup_dir/" 2>/dev/null || true
    done
    printf '%s\n' "$backup_dir"
}

# restore_backup <backup_dir>: put wg0.conf, clients/ and exports/
# back from the backup, and remove installer.conf when it did not
# exist before the migration.
restore_backup() {
    local backup_dir="$1"
    [[ -f "$backup_dir/$WG_IF.conf" ]] && cp -a "$backup_dir/$WG_IF.conf" "$WG_CONF"
    if [[ -d "$backup_dir/clients" ]]; then
        rm -rf "$CLIENTS_DIR"
        cp -a "$backup_dir/clients" "$CLIENTS_DIR"
    fi
    if [[ -d "$backup_dir/exports" ]]; then
        rm -rf "$EXPORTS_DIR"
        cp -a "$backup_dir/exports" "$EXPORTS_DIR"
    fi
    [[ "$INSTALLER_CONF_EXISTED" == "0" ]] && rm -f "$BASE/installer.conf"
}

# adopt_markers_in_config [--count-only]: rewrite the comment line
# above each managed peer's [Peer] block in wg0.conf to
# "# Client: <name>", preserving the peer's original comment as an
# extra line directly below the marker. Peers that already carry the
# right marker are left alone; a peer block with no comment line
# above [Peer] gets the marker inserted. Comment-only change:
# WireGuard ignores comments, and a full backup already exists
# before any write. The preserved original comment is cosmetic: a
# later `wireguard sync` rebuilds peer blocks from storage and drops it.
# The list parser tolerates the extra line (only "/^# Client: /"
# sets the name; plain comment lines are ignored — see
# lib/storage_file.sh). With --count-only nothing is written.
# Sets ADOPTED_MARKERS to the number of markers added (or to add).
# Globals in: managed_names/managed_pubs/managed_comments arrays.
adopt_markers_in_config() {
    local count_only=0
    [[ "${1:-}" == "--count-only" ]] && count_only=1
    local -a lines
    mapfile -t lines < "$WG_CONF"
    local added=0
    local i name pub comment j k peer_line above
    for i in "${!managed_names[@]}"; do
        name="${managed_names[$i]}"; pub="${managed_pubs[$i]}"; comment="${managed_comments[$i]:-}"
        # Find the peer block by its public key, then its [Peer] line.
        peer_line=-1
        for j in "${!lines[@]}"; do
            if [[ "${lines[$j]}" == "PublicKey = $pub" ]]; then
                for ((k=j; k>=0; k--)); do
                    if [[ "${lines[$k]}" == "[Peer]" ]]; then peer_line="$k"; break; fi
                done
                break
            fi
        done
        [[ "$peer_line" -ge 1 ]] || continue
        above=$((peer_line - 1))
        if [[ "${lines[$above]}" == "# Client: $name" ]]; then
            continue
        fi
        if [[ "${lines[$above]}" == "# "* ]]; then
            # Replace the plain comment with the marker, keep the
            # original comment as an extra line below it.
            lines[$above]="# Client: $name"
            if [[ -n "$comment" ]]; then
                lines=( "${lines[@]:0:$((above+1))}" "# $comment" "${lines[@]:$((above+1))}" )
            fi
        else
            # No comment line above [Peer]: insert the marker.
            lines=( "${lines[@]:0:$above}" "# Client: $name" "${lines[@]:$above}" )
        fi
        added=$((added + 1))
    done
    if [[ "$count_only" == "0" && "$added" -gt 0 ]]; then
        printf '%s\n' "${lines[@]}" > "$WG_CONF"
        chmod 600 "$WG_CONF"
    fi
    ADOPTED_MARKERS="$added"
}

# adopt_name_for_ip <ip>: name from a --adopt <ip>=<name> spec, or empty.
adopt_name_for_ip() {
    local spec ip name
    for spec in "${ADOPT_SPECS[@]:-}"; do
        ip="${spec%%=*}"; name="${spec#*=}"
        [[ "$ip" == "$1" ]] && { printf '%s\n' "$name"; return 0; }
    done
    return 1
}

# print_preview <header>: print what a migration would change,
# without writing anything. Reads migrate_cmd()'s locals (dynamic
# scoping, like adopt_markers_in_config). Returns 1 when the
# current config fails validation, 0 otherwise.
print_preview() {
    printf '%s\n' "$1"
    printf 'Base path:      %s\n' "$BASE"
    printf 'Interface:      %s\n' "$WG_IF"
    printf 'Server IP:      %s\n' "$SERVER_IP"
    printf 'Network:        %s\n' "$NETWORK_CIDR"
    printf 'Listen port:    %s\n' "$LISTEN_PORT"
    printf 'Endpoint:       %s\n' "${ENDPOINT:-<empty>}"
    printf 'Client DNS:     %s\n' "$CLIENT_DNS"
    printf 'IP forwarding:  %s\n' "$IP_FORWARDING"
    printf 'Backup path:    %s\n' "$backup_path"
    printf 'Managed clients (%d):\n' "$managed_count"
    for i in "${!managed_names[@]}"; do
        printf '  %s  %s\n' "${managed_names[$i]}" "${managed_ips[$i]}"
    done
    printf 'Unmanaged peers kept verbatim (%d):\n' "$unmanaged_count"
    for i in "${!unmanaged_ips[@]}"; do
        printf '  %s  %s\n' "${unmanaged_ips[$i]}" "${unmanaged_comments[$i]:-}"
    done
    adopt_markers_in_config --count-only
    printf 'Markers to add in wg0.conf: %d (comment-only change)\n' "$ADOPTED_MARKERS"
    if [[ ${#skipped[@]} -gt 0 ]]; then
        printf 'Skipped (%d):\n' "${#skipped[@]}"
        printf '  %s\n' "${skipped[@]}"
    fi
    if validate_config "$WG_CONF"; then
        printf 'Validation:     wg-quick strip OK\n'
    else
        printf 'Validation:     FAILED (wg-quick strip)\n'
        return 1
    fi
    return 0
}

# migrate_cmd <args...>: the `wireguard migrate` subcommand.
# Dispatched BEFORE load_config in bin/wireguard: migration
# CREATES installer.conf, so it must run without one. Runs the
# migration in six numbered steps (see progress_step in
# lib/common.sh). Exits (like the old standalone script) instead
# of returning, on every abort/success path except --help.
migrate_cmd() {
    # Defaults (WG_BASE / WG_IF_OVERRIDE win, like the CLI):
    # the real values are parsed from wg0.conf below.
    BASE="${WG_BASE:-${WG_INSTALL_BASE:-/etc/wireguard}}"
    WG_IF="${WG_IF_OVERRIDE:-wg0}"
    local ENDPOINT_ARG="" CLIENT_DNS="1.1.1.1"
    local DRY_RUN=0 FORCE=0 REGENERATE_EXPORTS=0 RESTART=0 YES=0
    local -a ADOPT_SPECS=()

    # --help works without root and without a config.
    local _arg
    for _arg in "$@"; do
        if [[ "$_arg" == "--help" || "$_arg" == "-h" ]]; then
            migrate_usage
            return 0
        fi
    done

    require_root
    acquire_lock

    while [[ $# -gt 0 ]]; do
        case "$1" in
            --base) BASE="$2"; shift 2 ;;
            --interface) WG_IF="$2"; shift 2 ;;
            --endpoint) ENDPOINT_ARG="$2"; shift 2 ;;
            --dns) CLIENT_DNS="$2"; shift 2 ;;
            --adopt) ADOPT_SPECS+=("$2"); shift 2 ;;
            --regenerate-exports) REGENERATE_EXPORTS=1; shift ;;
            --restart) RESTART=1; shift ;;
            --force) FORCE=1; shift ;;
            --dry-run|--check) DRY_RUN=1; shift ;;
            --yes) YES=1; shift ;;
            --help|-h) migrate_usage; return 0 ;;
            *) log_error "Unknown option: $1"; migrate_usage; exit 1 ;;
        esac
    done

    valid_ip "$CLIENT_DNS" || die "Invalid DNS server: $CLIENT_DNS"
    [[ "$BASE" == /* ]] || die "Base path must be absolute: $BASE"

    progress_begin 6
    progress_step "Parsing the existing WireGuard configuration"

    # TTY_FD: the file descriptor questions are read from — stdin
    # when it is a terminal, /dev/tty when the script was piped in
    # (one-liner: stdin is the curl pipe and must never be read
    # for an answer), empty when no terminal exists at all.
    local tty_fd=""
    if [[ -t 0 ]]; then
        tty_fd="0"
    elif [[ -r /dev/tty ]] && { exec 3</dev/tty; } 2>/dev/null; then
        tty_fd="3"
    fi

    # Defaults for derive_paths; the real values are parsed from
    # wg0.conf below and overwrite these.
    NETWORK_CIDR="10.66.66.0/24"
    SERVER_IP="10.66.66.1"
    LISTEN_PORT="51820"
    ENDPOINT=""
    IP_FORWARDING="no"
    derive_paths
    CONFIG_FILE="$BASE/installer.conf"
    local installer_existed=0
    [[ -f "$CONFIG_FILE" ]] && installer_existed=1
    INSTALLER_CONF_EXISTED="$installer_existed"

    [[ -f "$WG_CONF" ]] || die "No v1 installation found: $WG_CONF does not exist."
    if [[ "$installer_existed" == "1" && "$FORCE" == "0" ]]; then
        # "Already migrated" means there is nothing left to adopt:
        # every peer already carries a "# Client:" marker. An
        # adopted install (installer.conf written by install.sh,
        # peers not yet adopted) still has work to do, so plain
        # `wireguard migrate` proceeds there — --force is only
        # needed to re-run a migration that already adopted
        # everything.
        local _peers _markers
        _peers="$(grep -c '^\[Peer\]' "$WG_CONF" 2>/dev/null || true)"
        _markers="$(grep -c '^# Client: ' "$WG_CONF" 2>/dev/null || true)"
        if [[ "$_markers" -ge "$_peers" ]]; then
            log_info "Already migrated: $CONFIG_FILE exists (use --force to migrate again)."
            exit 0
        fi
    fi

    # --- parse the current wg0.conf (never backups/) -------------------
    local address server_ip prefix listen_port server_private
    address="$(parse_interface_value "$WG_CONF" "Address")"
    listen_port="$(parse_interface_value "$WG_CONF" "ListenPort")"
    server_private="$(parse_interface_value "$WG_CONF" "PrivateKey")"
    [[ -n "$address" && -n "$listen_port" && -n "$server_private" ]] \
        || die "Cannot parse $WG_CONF: Address, ListenPort and PrivateKey are required."
    server_ip="${address%%/*}"
    prefix="${address##*/}"
    valid_ip "$server_ip" || die "Invalid server Address in $WG_CONF: $address"
    [[ "$prefix" =~ ^[0-9]+$ ]] && [[ "$prefix" -ge 0 && "$prefix" -le 32 ]] \
        || die "Invalid Address prefix in $WG_CONF: $address"
    valid_port "$listen_port" || die "Invalid ListenPort in $WG_CONF: $listen_port"
    local network_ip
    network_ip="$(cidr_network "$server_ip" "$prefix")"
    NETWORK_CIDR="$network_ip/$prefix"
    SERVER_IP="$server_ip"
    LISTEN_PORT="$listen_port"

    # Server key files are only a hint, never the truth and never
    # overwritten. Report whether they agree with wg0.conf.
    if [[ -f "$BASE/server_private.key" ]]; then
        local stored_private
        stored_private="$(tr -d '[:space:]' < "$BASE/server_private.key")"
        if [[ "$stored_private" == "$server_private" ]]; then
            log_info "Note: server_private.key matches the PrivateKey in $WG_CONF."
        else
            log_info "Note: server_private.key differs from the PrivateKey in $WG_CONF; wg0.conf wins, the file is left untouched."
        fi
    fi
    [[ -f "$BASE/server_public.key" ]] && log_info "Note: server_public.key exists; it is left untouched."

    # IP forwarding: detected from NAT rules in wg0.conf, not assumed.
    if grep -q 'MASQUERADE' "$WG_CONF" 2>/dev/null; then
        IP_FORWARDING="yes"
    else
        IP_FORWARDING="no"
    fi

    # Endpoint: explicit argument wins, else auto-detect, else ask
    # interactively when possible. Never hardcoded.
    if [[ -n "$ENDPOINT_ARG" ]]; then
        ENDPOINT="$ENDPOINT_ARG"
        valid_endpoint "$ENDPOINT" || die "Invalid endpoint: $ENDPOINT (expected host:port)."
    else
        local detected
        detected="$(detect_public_ip)"
        if [[ -n "$detected" ]]; then
            ENDPOINT="$detected:$LISTEN_PORT"
            log_info "Detected public IP: $detected"
        elif [[ -n "$tty_fd" ]]; then
            read -r -p "Endpoint (public IP or DNS, with port) [$ENDPOINT]: " ENDPOINT <&"$tty_fd"
            [[ -n "$ENDPOINT" ]] || log_info "No endpoint given; installer.conf will leave ENDPOINT empty."
            [[ -z "$ENDPOINT" ]] || valid_endpoint "$ENDPOINT" || die "Invalid endpoint: $ENDPOINT"
        else
            ENDPOINT=""
            log_info "WARNING: Could not detect a public IP and no endpoint was given; ENDPOINT will be empty in installer.conf."
        fi
    fi

    # --- classify peers -------------------------------------------------
    # Managed: name|ip|public|dir|private|allowed|comment
    #   comment is the original "# ..." line above [Peer] (empty when
    #   the peer already carries a "# Client:" marker or has none);
    #   it is preserved below the marker when adoption rewrites it.
    # Unmanaged: ip|public|comment (kept verbatim unless adopted)
    local -a managed_names=() managed_ips=() managed_pubs=() managed_dirs=() managed_privs=() managed_allowed=() managed_comments=()
    local -a unmanaged_ips=() unmanaged_pubs=() unmanaged_comments=()
    local -a skipped=()
    local comment pub ips ip name dir_name private allowed spec adopt_name
    while IFS='|' read -r comment pub ips || [[ -n "$comment" ]]; do
        [[ -z "$pub" ]] && continue
        ip="${ips%%,*}"; ip="${ip%%/*}"
        valid_ip "$ip" || { skipped+=("peer with invalid IP: $ips"); continue; }
        if [[ "$comment" == Client:* ]]; then
            name="${comment#Client: }"
            name="$(printf '%s' "$name" | sed -e 's/^ *//' -e 's/ *$//')"
            # A directory with the client name, or one matching by
            # public key, is the same client.
            if [[ -d "$CLIENTS_DIR/$name" ]]; then
                dir_name="$name"
            else
                dir_name="$(find_dir_by_public "$pub" || true)"
            fi
            managed_names+=("$name"); managed_ips+=("$ip"); managed_pubs+=("$pub")
            managed_dirs+=("$dir_name"); managed_privs+=(""); managed_allowed+=(""); managed_comments+=("")
        else
            dir_name="$(find_dir_by_public "$pub" || true)"
            if [[ -z "$dir_name" && -n "$comment" ]]; then
                # Fall back to the directory named after the comment
                # ("# Laptop" -> laptop). This matters when the
                # public.key in that directory does NOT match wg0.conf:
                # the peer must then be a managed candidate whose key
                # check fails and skips it, not silently unmanaged.
                local slug
                slug="$(slugify "$comment")"
                [[ -n "$slug" && -d "$CLIENTS_DIR/$slug" ]] && dir_name="$slug"
            fi
            if [[ -n "$dir_name" ]]; then
                # Hand-made peer with a matching client directory:
                # adopted automatically under the directory name,
                # in interactive AND non-interactive runs.
                managed_names+=("$dir_name"); managed_ips+=("$ip"); managed_pubs+=("$pub")
                managed_dirs+=("$dir_name"); managed_privs+=(""); managed_allowed+=(""); managed_comments+=("$comment")
            else
                adopt_name="$(adopt_name_for_ip "$ip" || true)"
                if [[ -n "$adopt_name" ]]; then
                    valid_name "$adopt_name" || { skipped+=("$ip: invalid adopted name '$adopt_name'"); continue; }
                    managed_names+=("$adopt_name"); managed_ips+=("$ip"); managed_pubs+=("$pub")
                    managed_dirs+=(""); managed_privs+=(""); managed_allowed+=(""); managed_comments+=("$comment")
                else
                    unmanaged_ips+=("$ip"); unmanaged_pubs+=("$pub"); unmanaged_comments+=("$comment")
                fi
            fi
        fi
    done < <(parse_peers)

    # Interactive adoption for unmanaged peers with a name proposal.
    if [[ "$DRY_RUN" == "0" && "$YES" == "0" && -n "$tty_fd" && ${#unmanaged_ips[@]} -gt 0 ]]; then
        local i answer proposal
        for i in "${!unmanaged_ips[@]}"; do
            proposal=""
            [[ -n "${unmanaged_comments[$i]}" ]] && proposal="$(slugify "${unmanaged_comments[$i]}")"
            [[ -n "$proposal" ]] || proposal="client-$i"
            read -r -p "Adopt unmanaged peer ${unmanaged_ips[$i]} (${unmanaged_comments[$i]:-no comment}) as client name [$proposal] (empty = keep unmanaged): " answer <&"$tty_fd"
            [[ -z "$answer" ]] && continue
            valid_name "$answer" || { log_error "Invalid name '$answer', keeping peer unmanaged."; continue; }
            managed_names+=("$answer"); managed_ips+=("${unmanaged_ips[$i]}"); managed_pubs+=("${unmanaged_pubs[$i]}")
            managed_dirs+=(""); managed_privs+=(""); managed_allowed+=(""); managed_comments+=("${unmanaged_comments[$i]}")
            unset 'unmanaged_ips[i]' 'unmanaged_pubs[i]' 'unmanaged_comments[i]'
        done
        # Rebuild the unmanaged arrays without the adopted entries.
        unmanaged_ips=("${unmanaged_ips[@]:-}"); unmanaged_pubs=("${unmanaged_pubs[@]:-}"); unmanaged_comments=("${unmanaged_comments[@]:-}")
    fi

    # --- per-client key check (managed clients) ------------------------
    local i dir pub_file
    for i in "${!managed_names[@]}"; do
        name="${managed_names[$i]}"; ip="${managed_ips[$i]}"; pub="${managed_pubs[$i]}"
        dir="${managed_dirs[$i]}"
        private=""; allowed=""
        if [[ -n "$dir" && -d "$CLIENTS_DIR/$dir" ]]; then
            if [[ -f "$CLIENTS_DIR/$dir/public.key" ]]; then
                pub_file="$(tr -d '[:space:]' < "$CLIENTS_DIR/$dir/public.key")"
                if [[ "$pub_file" != "$pub" ]]; then
                    log_error "Skipping $name ($ip): public.key does not match wg0.conf."
                    skipped+=("$name ($ip): public key mismatch")
                    continue
                fi
            else
                log_info "Note: $name has no public.key; it will be created from wg0.conf."
            fi
            if [[ -f "$CLIENTS_DIR/$dir/private.key" ]]; then
                private="$(tr -d '[:space:]' < "$CLIENTS_DIR/$dir/private.key")"
            fi
            allowed="$(client_profile_allowed_ips "$CLIENTS_DIR/$dir" || true)"
        fi
        managed_privs[$i]="$private"
        managed_allowed[$i]="$allowed"
        # Remember the directory for clients found by public key even
        # when the name came from a "# Client:" marker.
        if [[ -z "$dir" ]]; then
            dir_name="$(find_dir_by_public "$pub" || true)"
            managed_dirs[$i]="$dir_name"
        fi
    done

    # Clients whose key check failed are removed from the migrate list.
    # (They stay in wg0.conf untouched.)
    if [[ ${#skipped[@]} -gt 0 ]]; then
        local -a keep_names=() keep_ips=() keep_pubs=() keep_dirs=() keep_privs=() keep_allowed=() keep_comments=()
        for i in "${!managed_names[@]}"; do
            name="${managed_names[$i]}"
            local skip=0 s
            for s in "${skipped[@]:-}"; do
                [[ "$s" == "$name ("* ]] && skip=1
            done
            [[ "$skip" == "1" ]] && continue
            keep_names+=("${managed_names[$i]}"); keep_ips+=("${managed_ips[$i]}"); keep_pubs+=("${managed_pubs[$i]}")
            keep_dirs+=("${managed_dirs[$i]}"); keep_privs+=("${managed_privs[$i]}"); keep_allowed+=("${managed_allowed[$i]}"); keep_comments+=("${managed_comments[$i]}")
        done
        managed_names=("${keep_names[@]:-}"); managed_ips=("${keep_ips[@]:-}"); managed_pubs=("${keep_pubs[@]:-}"); managed_dirs=("${keep_dirs[@]:-}"); managed_privs=("${keep_privs[@]:-}"); managed_allowed=("${keep_allowed[@]:-}"); managed_comments=("${keep_comments[@]:-}")
    fi

    local backup_path
    backup_path="$BACKUPS_DIR/migration-$(date +%Y%m%d-%H%M%S)"
    local managed_count="${#managed_names[@]}"
    local unmanaged_count="${#unmanaged_ips[@]}"
    progress_done

    # --- dry run / check: print only, write nothing --------------------
    progress_step "Migration preview and confirmation"
    if [[ "$DRY_RUN" == "1" ]]; then
        print_preview 'Migration dry run (nothing will be written):' || exit 1
        printf 'Nothing was changed.\n'
        exit 0
    fi

    # --- preview first, then one confirmation --------------------------
    # Interactive, no --yes: show the preview first, then ask ONCE
    # whether to migrate for real (default: no — a migration
    # changes a live WireGuard installation). --yes skips the
    # question. Without a terminal and without --yes, abort safely
    # instead of changing anything blindly.
    if [[ "$YES" == "0" ]]; then
        if [[ -n "$tty_fd" ]]; then
            print_preview 'Migration preview (nothing has been changed yet):' || exit 1
            printf '\n'
            local answer
            if ! read -r -p "Migrate for real? [y/N]: " answer <&"$tty_fd"; then
                log_info "Migration cancelled; nothing was changed."
                exit 0
            fi
            [[ "$answer" == "y" || "$answer" == "Y" ]] || { log_info "Migration cancelled; nothing was changed."; exit 0; }
        else
            log_error "Migration needs confirmation: run interactively, or pass --yes."
            exit 1
        fi
    fi
    progress_done

    # --- validate the current config BEFORE any write -------------------
    progress_step "Validating the current configuration"
    if ! validate_config "$WG_CONF"; then
        log_error "Validation failed: $WG_CONF does not pass wg-quick strip. Nothing was changed."
        exit 1
    fi
    progress_done

    # --- backup (before any write) ---------------------------------------
    progress_step "Creating a backup"
    local backup_dir
    backup_dir="$(backup_base)"
    log_info "Backup created: $backup_dir"
    progress_done

    # --- apply the migration ----------------------------------------------
    progress_step "Applying the migration"
    mkdir -p "$CLIENTS_DIR" "$EXPORTS_DIR" "$BACKUPS_DIR"
    chmod 700 "$CLIENTS_DIR" "$EXPORTS_DIR" "$BACKUPS_DIR" 2>/dev/null || true

    local server_public
    server_public="$(printf '%s' "$server_private" | wg pubkey 2>/dev/null || true)"
    [[ -n "$server_public" ]] || server_public="$(wg show "$WG_IF" public-key 2>/dev/null || true)"

    for i in "${!managed_names[@]}"; do
        name="${managed_names[$i]}"; ip="${managed_ips[$i]}"; pub="${managed_pubs[$i]}"
        private="${managed_privs[$i]}"; allowed="${managed_allowed[$i]}"
        dir="$CLIENTS_DIR/$name"
        mkdir -p "$dir"
        chmod 700 "$dir"
        printf '%s\n' "$pub" > "$dir/public.key"
        if [[ -n "$private" ]]; then
            printf '%s\n' "$private" > "$dir/private.key"
        fi
        printf '%s\n' "$ip" > "$dir/tunnel-ip"
        if [[ -n "$allowed" && "$allowed" != "$SERVER_IP/32" ]]; then
            printf '%s\n' "$allowed" > "$dir/allowed-ips"
        fi
        chmod 600 "$dir"/* 2>/dev/null || true
        # Exports: generate only when missing, unless --regenerate-exports.
        if [[ ! -f "$EXPORTS_DIR/$name.conf" || "$REGENERATE_EXPORTS" == "1" ]]; then
            write_client_export "$name" "$ip" "$private" "$server_public" "$allowed"
        fi
    done

    # Adopted peers get their "# Client:" marker in wg0.conf
    # (comment-only change; see adopt_markers_in_config).
    adopt_markers_in_config
    if [[ "$ADOPTED_MARKERS" -gt 0 ]]; then
        log_info "Added $ADOPTED_MARKERS # Client: marker(s) to $WG_CONF (original comments preserved below the marker)."
    fi

    # installer.conf (data only, 600) with the detected values.
    save_config "$BASE/installer.conf"
    progress_done

    # --- post-migration validation (restore on failure) --------------------
    progress_step "Validating the result"
    if ! validate_config "$WG_CONF"; then
        log_error "Validation failed after migration; restoring from backup: $backup_dir"
        restore_backup "$backup_dir"
        exit 1
    fi
    if ! doctor; then
        log_error "Doctor check reported issues after migration (see above). wg0.conf itself is unchanged and valid; run 'wireguard doctor' / 'wireguard sync' to inspect."
        exit 1
    fi

    if [[ "$RESTART" == "1" ]]; then
        log_info "Restarting WireGuard ($WG_IF)..."
        server_restart
    else
        log_info "WireGuard was not restarted (use --restart to restart it)."
    fi

    printf '\nMigration complete.\n'
    printf 'Backup:         %s\n' "$backup_dir"
    printf 'Server IP:      %s\n' "$SERVER_IP"
    printf 'Network:        %s\n' "$NETWORK_CIDR"
    printf 'Managed clients migrated: %d\n' "$managed_count"
    printf 'Unmanaged peers kept:     %d\n' "$unmanaged_count"
    printf 'Markers added in wg0.conf: %d\n' "$ADOPTED_MARKERS"
    # Audit row for the finished migration (0.2.17, actor
    # "migrator"). Best effort, never fails the migration.
    # $BASE is set at the top of migrate_cmd; cli_audit lives
    # in lib/agent.sh (sourced by bin/wireguard before this
    # file). Written before the skipped-clients exit below, so
    # a migration with skips still leaves its row.
    cli_audit "migrate" "migrator" "managed=$managed_count unmanaged=$unmanaged_count skipped=${#skipped[@]}" 2>/dev/null || true
    if [[ ${#skipped[@]} -gt 0 ]]; then
        printf 'Skipped clients (%d):\n' "${#skipped[@]}"
        printf '  %s\n' "${skipped[@]}"
        exit 1
    fi
    printf '\nNext step: verify the adopted clients:\n'
    printf '  wireguard list\n'
    printf '  wireguard clients\n'
    progress_done
    exit 0
}
