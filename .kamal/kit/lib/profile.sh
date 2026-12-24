# shellcheck shell=bash
# Deployment profiles: what one deployment needs that the repository doesn't
# hold (its hosts, domain, registry user…, and the secrets' file backend),
# kept outside the repo in $KIT_PROFILES_DIR/<app>/<deployment>/. Sourced by
# core.sh (kit_load_config reads the profile's deploy.env).
#
#   deploy.env      NAME='value' lines, mode 600 (the directory 700)
#   secrets/NAME    the file secret backend (lib/secret.sh)

# kit_profile_app: the app's name in the profile path: KIT_APP, else the
# Kamal config's `service:`, else the project directory's name.
kit_profile_app() {
  local app=${KIT_APP:-} file
  if [ -z "$app" ]; then
    # (kit_config_file lives in groups.sh, not loaded by the steps: same rule.)
    file=$(kit_conf KIT_KAMAL_CONFIG_FILE "")
    file=${file:-config/deploy.yml}
    file=${file#./}
    case $file in /*) ;; *) file="$(kit_project_dir)/$file" ;; esac
    [ ! -r "$file" ] || app=$(kit_yaml_get service "$file" 2>/dev/null || true)
    # ERB (service: <%= … %>) can't be told: the directory's name then.
    case $app in *"<%"*) app="" ;; esac
    [ -n "$app" ] || app=$(basename "$(kit_project_dir)")
  fi
  [[ $app =~ ^[a-z0-9][a-z0-9_.-]*$ ]] ||
    kit_die "app name '$app' can't name a profile (lower case letters, digits, _ . -): set KIT_APP"
  printf '%s\n' "$app"
}

# kit_profile_dir [DESTINATION]: the profile's directory (not created).
# DESTINATION defaults to KIT_DESTINATION; none is `default`. In the runner's
# container the host's profile is mounted: KIT_PROFILE_DIR names it.
kit_profile_dir() {
  local dest=${1:-${KIT_DESTINATION:-}} app
  if [ -n "${KIT_IN_RUNNER:-}" ] && [ -n "${KIT_PROFILE_DIR:-}" ]; then
    printf '%s\n' "$KIT_PROFILE_DIR"
    return
  fi
  # (Not inside the printf: a die there would only end the substitution.)
  app=$(kit_profile_app) || exit 1
  # A path part, and inside `security -i`'s quoted account: no / . " or spaces.
  [ -z "$dest" ] || [[ $dest =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] ||
    kit_die "destination '$dest' can't name a profile (letters, digits, _ -)"
  printf '%s/%s/%s\n' "${KIT_PROFILES_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kit/profiles}" "$app" "${dest:-default}"
}

# kit_profile_file [DESTINATION]: its deploy.env.
kit_profile_file() {
  local dir
  dir=$(kit_profile_dir "$@") || exit 1
  printf "%s/deploy.env\n" "$dir"
}

# kit_profile_names: the names the profile sets, one per line.
kit_profile_names() {
  local file
  file=$(kit_profile_file "$@")
  [ -f "$file" ] || return 0
  sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)=.*/\2/p' "$file"
}

# _kit_profile_rewrite NAME [LINE]: the profile without NAME's lines, plus
# LINE when given; written whole and moved into place (mode 600, directory 700).
_kit_profile_rewrite() {
  local name=$1 line=${2:-} dir file tmp
  dir=$(kit_profile_dir)
  file="$dir/deploy.env"
  (umask 077 && mkdir -p "$dir") || kit_die "can't create $dir"
  chmod 700 "$dir" 2>/dev/null || true
  tmp=$(umask 077 && mktemp "$dir/.deploy.env.XXXXXX") || kit_die "can't write in $dir"
  {
    if [ -f "$file" ]; then
      grep -v "^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$name=" "$file" || true
    fi
    [ -z "$line" ] || printf '%s\n' "$line"
  } >"$tmp" || {
    rm -f "$tmp"
    kit_die "can't write $file"
  }
  chmod 600 "$tmp"
  mv -f "$tmp" "$file"
}

# kit_profile_set NAME VALUE: NAME='VALUE' (a ' in VALUE written '\'').
kit_profile_set() {
  local name=${1:-} value=${2-} q="'" esc
  kit_is_name "$name" || kit_die "not a variable name: $name"
  case $value in *$'\n'*) kit_die "$name: a profile value can't hold a newline" ;; esac
  esc="'\\''"
  _kit_profile_rewrite "$name" "$name='${value//$q/$esc}'"
}

# kit_profile_unset NAME: drops NAME from the profile (not there: nothing).
kit_profile_unset() {
  kit_is_name "${1:-}" || kit_die "not a variable name: ${1:-}"
  [ -f "$(kit_profile_file)" ] || return 0
  _kit_profile_rewrite "$1"
}
