# shellcheck shell=bash
# The versions of an app: what the registry holds, and which of those are
# commits of the deploy branch (the candidates `kit deploy` offers).
# Sourced after core.sh, notify.sh (its curl quoting) and secret.sh.

# _kit_reg_get URL TOKEN BODY-FILE HEADER-FILE: GET URL (a bearer TOKEN
# when given, and with KIT_REGISTRY_USER, basic auth when BASIC is set),
# printing the HTTP status. The URL, token and credentials go to curl on
# stdin (`-K -`), never its command line.
_kit_reg_get() {
  local url=$1 token=$2 body=$3 hdr=$4 basic=${5:-}
  {
    printf 'url = "%s"\n' "$(_kit_curl_quote "$url")"
    [ -z "$token" ] || printf 'header = "Authorization: Bearer %s"\n' "$(_kit_curl_quote "$token")"
    [ -z "$basic" ] || printf 'user = "%s"\n' "$(_kit_curl_quote "$basic")"
  } | curl -K - -sS -m 30 -D "$hdr" -o "$body" -w '%{http_code}'
}

# _kit_reg_param NAME HEADERS: a parameter of a Bearer challenge
# (WWW-Authenticate: Bearer realm="…",service="…",scope="…").
_kit_reg_param() {
  tr -d '\r' <"$2" | sed -n 's/^[Ww][Ww][Ww]-[Aa]uthenticate:.*[ ,]'"$1"'="\([^"]*\)".*/\1/p' | sed -n 1p
}

# _kit_json_field NAME FILE: the string value of a top-level-ish "NAME" in
# FILE's JSON (the first one): enough for a registry's token answer.
_kit_json_field() {
  tr -d '\n' <"$2" | tr ',{}' '\n' | sed -n 's/^ *"'"$1"'" *: *"\([^"]*\)".*/\1/p' | sed -n 1p
}

# kit_registry_tags REPOSITORY: its tags, one per line, from the registry's
# v2 API (a Docker Hub name, or HOST/NAME). Anonymous, or with
# KIT_REGISTRY_USER and the KAMAL_REGISTRY_PASSWORD secret when the registry
# asks for a login. shortcut: no pagination (the Link: header), the
# registry's first page; upgrade when an app has more tags than that.
kit_registry_tags() {
  local repo=$1 host name scheme=https first url code token="" basic="" realm service scope pass body hdr tags rc=0
  command -v curl >/dev/null 2>&1 || { kit_error "curl missing: can't ask the registry"; return 1; }
  first=${repo%%/*}
  case $first in
    *.* | *:* | localhost) host=$first name=${repo#*/} ;;
    *)
      host=registry-1.docker.io name=$repo
      case $name in */*) ;; *) name=library/$name ;; esac
      ;;
  esac
  [ "$host" != "$repo" ] || { kit_error "not a repository: $repo"; return 1; }
  case ${host%%:*} in 127.0.0.1 | localhost) scheme=http ;; esac
  url="$scheme://$host/v2/$name/tags/list"
  body=$(mktemp) hdr=$(mktemp)
  code=$(_kit_reg_get "$url" "" "$body" "$hdr") || code=""
  if [ "$code" = 401 ]; then
    realm=$(_kit_reg_param realm "$hdr")
    service=$(_kit_reg_param service "$hdr")
    scope=$(_kit_reg_param scope "$hdr")
    [ -n "$scope" ] || scope="repository:$name:pull"
    if [ -n "$realm" ]; then
      if [ -n "$(kit_conf KIT_REGISTRY_USER "")" ] && pass=$(kit_secret_get KAMAL_REGISTRY_PASSWORD 2>/dev/null); then
        basic="$(kit_conf KIT_REGISTRY_USER ""):$pass"
      fi
      # The realm is the registry's answer: the password goes only over https
      # (or to a local registry, itself on plain http).
      case $realm in https://*) ;; *) [ "$scheme" = http ] || basic="" ;; esac
      code=$(_kit_reg_get "$realm?${service:+service=$service&}scope=$scope" "" "$body" "$hdr" "$basic") || code=""
      if [ "$code" = 200 ]; then
        token=$(_kit_json_field token "$body")
        [ -n "$token" ] || token=$(_kit_json_field access_token "$body")
      fi
    fi
    [ -n "$token" ] || { rm -f "$body" "$hdr"; kit_error "the registry $host wants a login (KIT_REGISTRY_USER and the KAMAL_REGISTRY_PASSWORD secret)"; return 1; }
    code=$(_kit_reg_get "$url" "$token" "$body" "$hdr") || code=""
  fi
  if [ "$code" = 200 ]; then
    tags=$(tr -d '\n' <"$body" | sed -n 's/.*"tags" *: *\[\([^]]*\)\].*/\1/p' | tr ',' '\n' | sed 's/^ *"//; s/" *$//; /^$/d')
    printf '%s\n' "$tags" | sed '/^$/d'
  else
    kit_error "the registry $host answered ${code:-nothing} for $name's tags"
    rc=1
  fi
  rm -f "$body" "$hdr"
  return "$rc"
}

# kit_deploy_candidates: the versions worth deploying, newest first, as
# SHA, DATE, GIT-TAGS (comma-separated) and SUBJECT, separated by the control char \037 (not a tab: read would merge empty fields): the last
# KIT_VERSIONS_LIMIT commits of the (first) deploy branch that the
# registry holds an image for (its tag is the full commit id).
kit_deploy_candidates() {
  local repository remote branch ref tags sha date subject gtags limit
  repository=$(kit_kamal_config_get repository "$(kit_kamal_config)") || exit 1
  [ -n "$repository" ] || { kit_error "couldn't tell the image from \`kamal config\`"; return 1; }
  tags=$(kit_registry_tags "$repository") || return 1
  remote=$(kit_conf KIT_GIT_REMOTE origin)
  branch=$(kit_words "$(kit_conf KIT_DEPLOY_BRANCH main)" | sed -n 1p)
  limit=$(kit_conf KIT_VERSIONS_LIMIT 20)
  if git -C "$KIT_PROJECT_DIR" fetch --quiet "$remote" "$branch" 2>/dev/null; then
    ref=FETCH_HEAD
  else
    kit_warn "could not fetch $remote/$branch: listing what's known here"
    ref="refs/remotes/$remote/$branch"
  fi
  git -C "$KIT_PROJECT_DIR" rev-parse --verify --quiet "$ref^{commit}" >/dev/null || { kit_error "no $remote/$branch here"; return 1; }
  tags=$'\n'$tags$'\n'
  while IFS=$'\t' read -r sha date subject; do
    # A case, not grep -q on a pipe (SIGPIPE under pipefail).
    case $tags in *$'\n'"$sha"$'\n'*) ;; *) continue ;; esac
    gtags=$(git -C "$KIT_PROJECT_DIR" tag --points-at "$sha" | paste -sd, -)
    printf '%s\037%s\037%s\037%s\n' "$sha" "$date" "$gtags" "$subject"
  done < <(git -C "$KIT_PROJECT_DIR" log -n "$limit" --format='%H%x09%cs%x09%s' "$ref")
}
