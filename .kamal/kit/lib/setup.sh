# shellcheck shell=bash
# `kit setup` (a deployer's first run: what the repo doesn't hold, asked for
# and kept in the deployment profile and the secret store) and the pieces of
# `kit init` that write a new project's files. Sourced by bin/kit after
# core.sh, groups.sh (kit_config_file), profile.sh and secret.sh.

# ------------------------------------------------------------ what's needed

# kit_required_env FILE...: the environment variables the Kamal config files
# read (ERB: ENV.fetch("X"), ENV.fetch("X", "default"), ENV["X"]), one
# `NAME<TAB>default` line each, in order of appearance. A name with a default
# is optional. shortcut: only literal names and quoted defaults are seen
# (an empty default reads as none, a default holding a ' is cut), when the
# config computes names, set them with `kit config set`.
kit_required_env() {
  local f t=$'\t' nm='[A-Za-z_][A-Za-z0-9_]*'
  for f in "$@"; do
    [ ! -r "$f" ] || sed 's/^[[:space:]]*#.*//' "$f"
  done 2>/dev/null | tr "'" '"' |
    { grep -oE "ENV(\.fetch\([[:space:]]*\"$nm\"([[:space:]]*,[[:space:]]*\"[^\"]*\")?|\[[[:space:]]*\"$nm\")" || true; } |
    sed -E \
      -e "s/^ENV\.fetch\([[:space:]]*\"($nm)\"[[:space:]]*,[[:space:]]*\"([^\"]*)\".*\$/\1$t\2${t}1/" \
      -e "s/^ENV\.fetch\([[:space:]]*\"($nm)\".*\$/\1$t${t}0/" \
      -e "s/^ENV\[[[:space:]]*\"($nm)\".*\$/\1$t${t}0/" |
    awk -F'\t' '
      !($1 in seen) { seen[$1] = 1; order[++n] = $1 }
      { if ($3 == 1) { if (!($1 in def)) def[$1] = $2 } else req[$1] = 1 }
      END { for (i = 1; i <= n; i++) { k = order[i]; print k "\t" ((k in req) ? "" : def[k]) } }'
}

# kit_required_secrets [DESTINATION]: the names `kit secret get NAME` reads
# in .kamal/secrets, secrets-common and secrets.DESTINATION, one per line.
kit_required_secrets() {
  local dest=${1:-${KIT_DESTINATION:-}} dir=${KIT_CONFIG_DIR:-$(kit_project_dir)/.kamal} f
  for f in "$dir/secrets" "$dir/secrets-common" ${dest:+"$dir/secrets.$dest"}; do
    [ ! -r "$f" ] || sed 's/^[[:space:]]*#.*//' "$f"
  done 2>/dev/null |
    { grep -oE 'secret get [A-Za-z_][A-Za-z0-9_]*' || true; } |
    awk '!s[$3]++ { print $3 }'
}

# kit_setup_config_files [DESTINATION]: the Kamal config files (absolute),
# the destination's overlay (config/deploy.<dest>.yml) after the base.
kit_setup_config_files() {
  local dest=${1:-${KIT_DESTINATION:-}} base
  base=$(kit_config_file "$(kit_conf KIT_KAMAL_CONFIG_FILE "")")
  case $base in /*) ;; *) base="$(kit_project_dir)/$base" ;; esac
  printf '%s\n' "$base"
  [ -z "$dest" ] || printf '%s\n' "${base%.*}.$dest.${base##*.}"
}

# ------------------------------------------------------------------- setup

# _kit_origin_slug: owner/repo of the origin remote, lower case (GitHub
# style URLs, https or ssh); empty when there is none.
_kit_origin_slug() {
  local url
  url=$(git -C "$(kit_project_dir)" remote get-url origin 2>/dev/null) || return 0
  url=${url%/}
  url=${url%.git}
  [[ $url =~ [:/]([^/:]+)/([^/:]+)$ ]] || return 0
  printf '%s/%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" | tr '[:upper:]' '[:lower:]'
}

# _kit_setup_label NAME: what to ask for.
_kit_setup_label() {
  case $1 in
    KIT_HOSTS) echo "Server address(es), space-separated" ;;
    KIT_DOMAIN) echo "Public domain (the proxy's host)" ;;
    KIT_SSH_USER) echo "SSH user on the servers" ;;
    KIT_REGISTRY) echo "Image registry" ;;
    KIT_REGISTRY_USER) echo "Registry user (GitHub owner for ghcr.io)" ;;
    KIT_IMAGE_NAME) echo "Image name (owner/repo)" ;;
    KIT_SSL) echo "TLS through the proxy (true/false)" ;;
    *) echo "$1" ;;
  esac
}

# _kit_setup_default NAME TEMPLATE-DEFAULT: the default offered.
_kit_setup_default() {
  local slug
  slug=$(_kit_origin_slug)
  case $1 in
    KIT_REGISTRY_USER) [ -z "$slug" ] || { echo "${slug%%/*}"; return; } ;;
    KIT_IMAGE_NAME) [ -z "$slug" ] || { echo "$slug"; return; } ;;
  esac
  printf '%s\n' "${2:-}"
}

# _kit_setup_ask: prompt on fd 3 (the terminal). _kit_setup_ask PROMPT [hidden]
# sets REPLY.
_kit_setup_ask() {
  printf '%s' "$1" >&2
  if [ "${2:-}" = hidden ]; then
    IFS= read -rs -u 3 REPLY || REPLY=""
    printf '\n' >&2
  else
    IFS= read -r -u 3 REPLY || REPLY=""
  fi
}

_kit_random_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
    echo
  fi
}

# kit_setup [GIT-URL] [DESTINATION] [RECONFIGURE]
kit_setup() {
  local url=${1:-} dest=${2:-} reconf=${3:-false}
  local tty=${KIT_TTY:-/dev/tty} have_tty=false
  local name apps dir line default label value missing="" n secrets hosts managed f files=()

  if [ -n "$url" ]; then
    name=$(basename "$url")
    name=$(printf '%s' "${name%.git}" | tr '[:upper:]' '[:lower:]')
    [[ $name =~ ^[a-z0-9][a-z0-9_.-]*$ ]] || kit_die "can't name a clone after '$url'"
    apps=${KIT_APPS_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/kit/apps}
    dir=$apps/$name
    if [ -e "$dir" ]; then
      [ -f "$dir/.git/kit-app" ] || kit_die "$dir exists and isn't a kit-managed clone"
      git -C "$dir" fetch --quiet origin || kit_die "can't fetch $url"
      git -C "$dir" remote set-head origin -a >/dev/null 2>&1 || true
      git -C "$dir" checkout --detach --quiet origin/HEAD || kit_die "can't check out the default branch of $url"
      kit_ok "updated $dir"
    else
      mkdir -p "$apps"
      git clone --quiet --filter=blob:none "$url" "$dir" || kit_die "can't clone $url"
      : >"$dir/.git/kit-app"
      kit_ok "cloned $url into $dir"
    fi
    KIT_PROJECT_DIR=$dir
    export KIT_PROJECT_DIR
    cd "$dir" || exit 1
  fi

  managed=false
  [ ! -f "$(kit_project_dir)/.git/kit-app" ] || managed=true
  [ -f "$(kit_project_dir)/.kamal/kit.env" ] ||
    kit_die "this repository isn't set up for deploy-kit: its developer runs \`kit init\`"
  kit_load_config "$dest"
  dest=$KIT_DESTINATION
  [ -f "$(kit_setup_config_files "$dest" | sed -n 1p)" ] ||
    kit_die "this repository isn't set up for deploy-kit: its developer runs \`kit init\`"

  if (: <"$tty") 2>/dev/null; then have_tty=true; exec 3<"$tty"; fi

  # The variables the config reads, and the secrets it asks for.
  local profile_names
  while IFS= read -r f; do files+=("$f"); done < <(kit_setup_config_files "$dest")
  profile_names=" $(kit_profile_names "$dest" | tr '\n' ' ') "
  while IFS=$'\t' read -r n default; do
    [ -n "$n" ] || continue
    if [ "$reconf" != true ]; then
      case $profile_names in *" $n "*) continue ;; esac
      # Set where the kit reads it (kit.env, the environment): nothing to ask.
      [ -z "${!n:-}" ] || continue
      # An optional name with a computed or template default needs no answer.
      [ -z "$default" ] || { [ "$have_tty" = true ] || continue; }
    fi
    if [ "$have_tty" != true ]; then
      missing="$missing  $n: kit config set $n=..."$'\n'
      continue
    fi
    default=$(_kit_setup_default "$n" "$default")
    label=$(_kit_setup_label "$n")
    while :; do
      _kit_setup_ask "$label${default:+ [$default]}: "
      value=${REPLY:-$default}
      [ -n "$value" ] && break
      printf '%s is required.\n' "$n" >&2
    done
    kit_profile_set "$n" "$value"
    export "$n=$value"
  done < <(kit_required_env "${files[@]}")

  secrets=$(kit_required_secrets "$dest")
  for n in $secrets; do
    if [ "$reconf" != true ] && kit_secret_get "$n" >/dev/null 2>&1; then continue; fi
    if [ "$have_tty" != true ]; then
      missing="$missing  $n: printf %s VALUE | kit secret set $n"$'\n'
      continue
    fi
    [ "$(kit_secret_backend)" != command ] ||
      kit_die "$n: KIT_SECRETS=command can't store it: set it in your secret manager"
    [ "$n" != KAMAL_REGISTRY_PASSWORD ] || printf 'KAMAL_REGISTRY_PASSWORD: a GitHub token with only read:packages\n' >&2
    _kit_setup_ask "$n (hidden): " hidden
    value=$REPLY
    if [ -z "$value" ]; then
      _kit_setup_ask "empty: generate a random value for $n? [y/N] "
      case $REPLY in
        [yY]*) value=$(_kit_random_secret) ;;
        *) missing="$missing  $n: not set"$'\n'; continue ;;
      esac
    fi
    printf '%s' "$value" | kit_secret_set "$n"
  done
  [ "$have_tty" != true ] || exec 3<&-

  if [ -n "$missing" ]; then
    printf 'Still missing:\n%s' "$missing" >&2
    [ "$have_tty" = true ] || kit_info "no terminal to ask on: set them as above and run \`kit setup\` again"
    exit 1
  fi

  # What the config does with the answers.
  kit_load_config "$dest"
  kit_require_kamal
  if ! line=$(kit_kamal config 2>&1); then
    printf '%s\n' "$line" >&2
    kit_die "kamal config fails with these settings (above): kit config show; kit config set NAME=VALUE; kit setup --reconfigure"
  fi
  kit_ok "kamal config is valid"

  hosts=$(kit_words "${KIT_HOSTS:-}" | sed -n 1p)
  {
    printf '\nNext:\n'
    printf '  A new server (docs/host.md):  kit host remote root@%s\n' "${hosts:-<host>}"
    if [ "$managed" = true ]; then
      printf '  Deploy:                       kit -a %s deploy%s\n' "$(basename "$(kit_project_dir)")" "${dest:+ -d $dest}"
    else
      printf '  Deploy:                       kit deploy%s\n' "${dest:+ -d $dest}"
    fi
  } >&2
}

# ------------------------------------------------------------------- init

# _kit_dockerfile_facts PROJECT: sets D_PORT, D_HEALTH and D_VOLUMES (paths,
# space-separated) from the Dockerfile. Values are restricted to characters
# that are safe in the template and in YAML.
_kit_dockerfile_facts() {
  local file="$1/Dockerfile" p
  D_PORT=80 D_HEALTH=/up D_VOLUMES=""
  [ -r "$file" ] || return 0
  p=$(sed -n 's/^[[:space:]]*[Ee][Xx][Pp][Oo][Ss][Ee][[:space:]]\{1,\}\([0-9]\{1,5\}\).*/\1/p' "$file" | sed -n 1p)
  [ -z "$p" ] || D_PORT=$p
  p=$(grep -i -A3 '^[[:space:]]*HEALTHCHECK' "$file" 2>/dev/null |
    sed -n 's|.*https\{0,1\}://[^/[:space:]"'"'"']*\(/[A-Za-z0-9/_.~-]*\).*|\1|p' | sed -n 1p || true)
  [ -z "$p" ] || D_HEALTH=$p
  D_VOLUMES=$(grep -i '^[[:space:]]*VOLUME' "$file" 2>/dev/null |
    sed 's/^[[:space:]]*[Vv][Oo][Ll][Uu][Mm][Ee]//; s/[],["]/ /g' | tr -s ' \t' '\n' |
    grep -E '^/[A-Za-z0-9/_.~-]*$' | tr '\n' ' ' || true)
}

# kit_init_deploy_yml PROJECT: config/deploy.yml from the template, filled
# from the repository (origin, Dockerfile). Prints nothing; warns on gaps.
kit_init_deploy_yml() {
  local project=$1 slug owner service image text vols="" n=0 v
  slug=$(_kit_origin_slug)
  owner=${slug%%/*}
  service=${slug#*/}
  [ -n "$slug" ] || service=$(basename "$project")
  service=$(printf '%s' "$service" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9\n' '-' | sed 's/^-*//; s/-*$//')
  [ -n "$service" ] || service=app
  if [ -n "$owner" ]; then image="$owner/$service"; else
    image="<owner>/$service"
    kit_warn "no GitHub origin: set the image owner in config/deploy.yml (KIT_IMAGE_NAME's default)"
  fi
  if [ -f "$project/Dockerfile" ]; then _kit_dockerfile_facts "$project"; else
    D_PORT=80 D_HEALTH=/up D_VOLUMES=""
    kit_warn "no Dockerfile here: the image can't be built; app_port and the health path are guesses"
  fi
  for v in $D_VOLUMES; do
    n=$((n + 1))
    vols="$vols  - \"${service}_$n:$v\""$'\n'
  done
  [ -z "$vols" ] || vols=$'\nvolumes:\n'"$vols"
  text=$(cat "$KIT_HOME/templates/project/config/deploy.yml")
  # Every value is [a-z0-9/_.~<>-] (see above): safe as bash replacement text.
  text=${text//@SERVICE@/$service}
  text=${text//@IMAGE@/$image}
  text=${text//@PORT@/$D_PORT}
  text=${text//@HEALTH@/$D_HEALTH}
  text=${text//@VOLUMES@/${vols%$'\n'}}
  mkdir -p "$project/config"
  printf '%s\n' "$text" >"$project/config/deploy.yml"
}

# kit_init_secrets PROJECT KIT: .kamal/secrets (commands only, no values).
kit_init_secrets() {
  local project=$1 kitcmd=$2
  [ ! -e "$project/.kamal/secrets" ] || return 0
  cat >"$project/.kamal/secrets" <<EOF
# Commands only: the values live outside the repository (kit secret set NAME).
# Add your app's own: NAME=\$($kitcmd secret get NAME)
KAMAL_REGISTRY_PASSWORD=\$($kitcmd secret get KAMAL_REGISTRY_PASSWORD)
EOF
  kit_ok "wrote .kamal/secrets (commands, no values)"
}

# kit_init_kit_env PROJECT SLUG: .kamal/kit.env from the template: image
# mode, with the attestation gate when the repository can have attestations.
kit_init_kit_env() {
  local project=$1 slug=$2 fresh=${3:-true} vis pre signer text note
  vis=$(cd "$project" && gh repo view --json visibility -q .visibility 2>/dev/null) || vis=""
  pre="freeze role-guard require-pushed attestation notify"
  signer="KIT_ATTESTATION_SIGNER_WORKFLOW=${slug:-<owner>/<app>}/.github/workflows/build.yml"
  [ -n "$slug" ] || signer="# $signer"
  if [ "$vis" = PUBLIC ]; then note=""; else
    pre="freeze role-guard require-pushed notify"
    note="# No attestation gate: ${vis:-visibility unknown}, and attestations on private repositories need GitHub Enterprise Cloud. Public: add attestation to the list above and set the signer."
    signer="# $signer"
  fi
  text=$(cat "$KIT_HOME/templates/project/.kamal/kit.env")
  text=${text//@PRE_DEPLOY@/$pre}
  text=${text//@SIGNER@/$signer}
  text=${text//@ATTEST_NOTE@/$note}
  if [ "$fresh" != true ]; then
    # The config isn't the template's: no KIT_DOMAIN to make "/up" a URL.
    text=${text//KIT_SMOKE_URLS=\"\/up\"/# Set KIT_DOMAIN (kit config set KIT_DOMAIN=...) for \"/up\", or give full URLs:
# KIT_SMOKE_URLS=\"/up\"}
  fi
  printf '%s\n' "$text" >"$project/.kamal/kit.env"
}
