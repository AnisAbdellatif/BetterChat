# shellcheck shell=bash
# Secrets for a deployment, kept outside the repo: `kit secret get|set|list|rm`.
# Sourced by bin/kit after core.sh. KIT_SECRETS picks the backend:
#
#   auto      keychain if this machine has one, else file (the default)
#   keychain  macOS `security`, or Linux `secret-tool` (needs a D-Bus session)
#   file      <profile>/secrets/NAME (mode 600)
#   command   KIT_SECRETS_COMMAND NAME: a secret manager's CLI (read-only)
#
# A value never appears on a command line (`ps` shows it to every user):
# `security -i` reads its command on stdin, `secret-tool` the value on
# stdin, and values go to the keychain base64-encoded (a newline can't
# break either one). `get` prints the value as stored, without a newline of
# its own, and fails with nothing on stdout when there is none: Kamal must
# never be handed an empty value.

_KIT_KEYCHAIN_SERVICE=deploy-kit

# _kit_keychain_kind: macos, linux, or nothing: the keychain this machine
# has. None in the runner's container: it can't reach the host's.
_kit_keychain_kind() {
  [ -z "${KIT_IN_RUNNER:-}" ] || return 1
  if [ "$(uname -s)" = Darwin ]; then
    command -v security >/dev/null 2>&1 && echo macos
  elif command -v secret-tool >/dev/null 2>&1 && [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    echo linux
  fi
}

# kit_secret_backend: the backend in use: keychain, file or command.
kit_secret_backend() {
  local backend
  backend=$(kit_conf KIT_SECRETS auto)
  case $backend in
    auto)
      if [ -n "$(_kit_keychain_kind || true)" ]; then echo keychain; else echo file; fi
      ;;
    keychain)
      [ -z "${KIT_IN_RUNNER:-}" ] ||
        kit_die "KIT_RUNNER=docker can't reach this machine's keychain: KIT_SECRETS=file or command"
      [ -n "$(_kit_keychain_kind || true)" ] ||
        kit_die "KIT_SECRETS=keychain: no keychain here (macOS's security, or secret-tool with a D-Bus session): KIT_SECRETS=file or command"
      echo keychain
      ;;
    file | command) echo "$backend" ;;
    *) kit_die "KIT_SECRETS=$backend: auto, keychain, file or command" ;;
  esac
}

_kit_secret_name() { kit_is_name "${1:-}" || kit_die "not a secret name: ${1:-}"; }

# The keychain's account for NAME: <app>/<deployment>/NAME.
_kit_secret_account() {
  local dir
  dir=$(kit_profile_dir)
  printf '%s/%s/%s\n' "$(basename "$(dirname "$dir")")" "$(basename "$dir")" "$1"
}

_kit_b64_encode() { base64 | tr -d '\n'; }
# macOS's older base64 decodes with -D.
_kit_b64_decode() { if printf '' | base64 -d >/dev/null 2>&1; then base64 -d; else base64 -D; fi; }

# kit_secret_get NAME: the value on stdout; exit 1, a message and nothing
# on stdout when there is none.
kit_secret_get() {
  local name=${1:-} backend value file acct
  _kit_secret_name "$name"
  backend=$(kit_secret_backend)
  case $backend in
    file)
      file="$(kit_profile_dir)/secrets/$name"
      [ -s "$file" ] || {
        kit_error "no secret $name (kit secret set $name)"
        return 1
      }
      cat "$file"
      ;;
    command)
      [ -n "$(kit_conf KIT_SECRETS_COMMAND "")" ] || kit_die "KIT_SECRETS=command needs KIT_SECRETS_COMMAND"
      # Captured whole: a failing command, or an empty answer, gives nothing
      # (its stderr goes through: "not signed in" is worth seeing).
      value=$(sh -c "$(kit_conf KIT_SECRETS_COMMAND "")" kit-secret "$name"; printf x) || true
      value=${value%x}
      [ -n "$value" ] || {
        kit_error "no secret $name from KIT_SECRETS_COMMAND"
        return 1
      }
      printf '%s' "$value"
      ;;
    keychain)
      acct=$(_kit_secret_account "$name")
      case $(_kit_keychain_kind) in
        macos) value=$(security find-generic-password -s "$_KIT_KEYCHAIN_SERVICE" -a "$acct" -w 2>/dev/null) || value="" ;;
        linux) value=$(secret-tool lookup service "$_KIT_KEYCHAIN_SERVICE" account "$acct" 2>/dev/null) || value="" ;;
      esac
      [ -n "$value" ] || {
        kit_error "no secret $name (kit secret set $name)"
        return 1
      }
      printf '%s' "$value" | _kit_b64_decode
      ;;
  esac
}

# kit_secret_set NAME: stores stdin as NAME's value (not empty).
kit_secret_set() {
  local name=${1:-} backend dir file tmp acct b64
  _kit_secret_name "$name"
  backend=$(kit_secret_backend)
  case $backend in
    command) kit_die "KIT_SECRETS=command: set $name in your secret manager" ;;
    file)
      dir="$(kit_profile_dir)/secrets"
      (umask 077 && mkdir -p "$dir") || kit_die "can't create $dir"
      chmod 700 "$dir" "$(dirname "$dir")" 2>/dev/null || true
      tmp=$(umask 077 && mktemp "$dir/.tmp.XXXXXX") || kit_die "can't write in $dir"
      cat >"$tmp"
      if [ ! -s "$tmp" ]; then
        rm -f "$tmp"
        kit_die "$name: an empty value isn't stored"
      fi
      chmod 600 "$tmp"
      mv -f "$tmp" "$dir/$name"
      ;;
    keychain)
      acct=$(_kit_secret_account "$name")
      b64=$(_kit_b64_encode)
      [ -n "$b64" ] || kit_die "$name: an empty value isn't stored"
      case $(_kit_keychain_kind) in
        macos)
          # -i: the command comes on stdin (printf is a builtin: no argv).
          printf 'add-generic-password -U -s %s -a "%s" -w %s\n' "$_KIT_KEYCHAIN_SERVICE" "$acct" "$b64" |
            security -i >/dev/null 2>&1 || kit_die "the keychain refused $name"
          security find-generic-password -s "$_KIT_KEYCHAIN_SERVICE" -a "$acct" >/dev/null 2>&1 ||
            kit_die "the keychain didn't keep $name"
          ;;
        linux)
          printf '%s' "$b64" | secret-tool store --label "deploy-kit $acct" service "$_KIT_KEYCHAIN_SERVICE" account "$acct" ||
            kit_die "secret-tool refused $name"
          ;;
      esac
      ;;
  esac
  _kit_secret_index add "$name"
}

# kit_secret_rm NAME: forgets NAME (not there: nothing).
kit_secret_rm() {
  local name=${1:-} backend acct
  _kit_secret_name "$name"
  backend=$(kit_secret_backend)
  case $backend in
    command) kit_die "KIT_SECRETS=command: remove $name in your secret manager" ;;
    file) rm -f "$(kit_profile_dir)/secrets/$name" ;;
    keychain)
      acct=$(_kit_secret_account "$name")
      case $(_kit_keychain_kind) in
        macos) security delete-generic-password -s "$_KIT_KEYCHAIN_SERVICE" -a "$acct" >/dev/null 2>&1 || true ;;
        linux) secret-tool clear service "$_KIT_KEYCHAIN_SERVICE" account "$acct" >/dev/null 2>&1 || true ;;
      esac
      ;;
  esac
  _kit_secret_index remove "$name"
}

# kit_secret_list: the names set, one per line (the profile's secrets.index:
# keychains can't be listed without dumping every item).
kit_secret_list() {
  local index
  [ "$(kit_secret_backend)" != command ] || kit_die "KIT_SECRETS=command: the secret manager lists them"
  index="$(kit_profile_dir)/secrets.index"
  [ ! -f "$index" ] || sort -u "$index"
}

# _kit_secret_index add|remove NAME: the profile's list of names set (not
# for the command backend, which never sets any).
_kit_secret_index() {
  local op=$1 name=$2 dir index tmp
  dir=$(kit_profile_dir)
  index="$dir/secrets.index"
  [ "$op" = add ] || [ -f "$index" ] || return 0
  (umask 077 && mkdir -p "$dir") || kit_die "can't create $dir"
  chmod 700 "$dir" 2>/dev/null || true
  tmp=$(umask 077 && mktemp "$dir/.secrets.index.XXXXXX") || kit_die "can't write in $dir"
  {
    [ ! -f "$index" ] || grep -vxF -- "$name" "$index" || true
    [ "$op" != add ] || printf '%s\n' "$name"
  } >"$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$index"
}
