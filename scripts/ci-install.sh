#!/usr/bin/env bash
# Installs what a hosted CI job needs from the network, within a time limit:
#   scripts/ci-install.sh postgres <major>   (server binaries from PGDG, without a default cluster)
#   scripts/ci-install.sh browsers <chromium|webkit>...   (of the locked Playwright version)
#
# Neither apt nor the Playwright download limits its total time: a silent server holds apt for many
# minutes, and one that keeps sending a few bytes holds the browser download without end. Each
# network phase therefore has three attempts of two minutes and keeps the files that earlier attempts
# completed. Only an attempt that ran out of time is repeated; any other failure ends the step at
# once. Packages are unpacked from the downloaded files without a limit, because a stopped apt leaves
# dpkg running and its database locked.
set -euo pipefail

limit_seconds=120
attempts=3
as_root=(sudo env "PATH=$PATH" DEBIAN_FRONTEND=noninteractive)
apt_install=(apt-get install --yes --no-install-recommends)

# bounded <phase> [as_root] <command>...
# For root's processes timeout itself runs as root, because it could not stop them otherwise.
bounded() {
  local phase="$1" attempt status started
  local command=(timeout --kill-after=10 "$limit_seconds")
  shift
  if [[ "$1" == as_root ]]; then
    command=("${as_root[@]}" "${command[@]}")
    shift
  fi
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    started=$SECONDS
    status=0
    "${command[@]}" "$@" || status=$?
    if ((status == 0)); then
      echo "${phase}: finished in $((SECONDS - started)) s on attempt ${attempt}"
      return 0
    fi
    # timeout exits with 124, or 137 when the command had to be killed.
    if ((status != 124 && status != 137)); then
      echo "::error title=${phase}::Failed with exit code ${status} on attempt ${attempt}"
      return "$status"
    fi
    echo "::warning title=${phase}::No result within ${limit_seconds} s, attempt ${attempt} of ${attempts}"
  done
  echo "::error title=${phase}::No result in ${attempts} attempts of ${limit_seconds} s"
  return 1
}

install_packages() {
  bounded "Download system packages" as_root "${apt_install[@]}" --download-only "$@"
  "${as_root[@]}" "${apt_install[@]}" --no-download "$@"
}

add_postgres_repository() {
  local key=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc codename
  sudo install -d -m 0755 /etc/postgresql-common/createcluster.d /usr/share/postgresql-common/pgdg
  echo "create_main_cluster = false" | sudo tee /etc/postgresql-common/createcluster.d/pqe-ci.conf
  bounded "Download the PGDG key" as_root curl --fail --silent --show-error --location \
    --output "$key" https://www.postgresql.org/media/keys/ACCC4CF8.asc
  codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"
  echo "deb [signed-by=${key}] https://apt.postgresql.org/pub/repos/apt ${codename}-pgdg main" |
    sudo tee /etc/apt/sources.list.d/pgdg.list
}

if (($# < 2)) || [[ "$1" != postgres && "$1" != browsers ]]; then
  echo "usage: $0 postgres <major> | browsers <name>..." >&2
  exit 2
fi
kind="$1"
shift
if [[ "$kind" == postgres ]]; then
  add_postgres_repository
fi

bounded "Update package lists" as_root apt-get update
if [[ "$kind" == postgres ]]; then
  install_packages "postgresql-$1"
  "/usr/lib/postgresql/$1/bin/postgres" --version | grep -E "\(PostgreSQL\) $1\."
  exit
fi

playwright=(node node_modules/playwright/cli.js)
# The dry run prints one indented name per missing package and fails while any is missing.
missing="$("${playwright[@]}" install-deps --dry-run "$@" | sed -n 's/^  //p')" || true
if [[ -n "$missing" ]]; then
  mapfile -t packages <<<"$missing"
  install_packages "${packages[@]}"
fi
"${playwright[@]}" install-deps --dry-run "$@"
bounded "Download browsers" "${playwright[@]}" install "$@"
