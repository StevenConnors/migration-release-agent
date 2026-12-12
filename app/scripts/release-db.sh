#!/bin/sh
# Starts the release Postgres on 127.0.0.1:54329 (user release, password release).
# Uses Docker when a daemon is running, otherwise a private cluster under app/.release-pg.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
PORT=54329
DIR="$ROOT/.release-pg"

ready() {
  if command -v pg_isready >/dev/null 2>&1; then
    pg_isready -q -h 127.0.0.1 -p "$PORT"
  else
    node -e 'const s=require("net").connect(+process.argv[1],"127.0.0.1");s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1))' "$PORT"
  fi
}

pg_bin() {
  if command -v "$1" >/dev/null 2>&1; then
    command -v "$1"
    return
  fi
  ls /usr/lib/postgresql/*/bin/"$1" 2>/dev/null | sort -V | tail -1
}

up() {
  if ready; then
    echo "release database already running on $PORT"
    return
  fi
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    (cd "$ROOT" && docker compose up -d --wait)
    return
  fi
  INITDB="$(pg_bin initdb)"
  PG_CTL="$(pg_bin pg_ctl)"
  if [ -z "$INITDB" ] || [ -z "$PG_CTL" ]; then
    echo "No Docker daemon and no Postgres server binaries. Install Docker, or run: sudo apt-get install -y postgresql" >&2
    exit 1
  fi
  if [ ! -f "$DIR/data/PG_VERSION" ]; then
    mkdir -p "$DIR"
    "$INITDB" -D "$DIR/data" -U release --auth=trust -E UTF8 --locale=C >"$DIR/initdb.log"
  fi
  "$PG_CTL" -D "$DIR/data" -l "$DIR/server.log" -w \
    -o "-p $PORT -k $DIR -c listen_addresses=127.0.0.1" start >/dev/null
  echo "release database started on $PORT"
}

down() {
  if [ -f "$DIR/data/postmaster.pid" ]; then
    "$(pg_bin pg_ctl)" -D "$DIR/data" -m fast stop >/dev/null
  elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    (cd "$ROOT" && docker compose down)
  fi
}

case "${1:-up}" in
  up) up ;;
  down) down ;;
  *)
    echo "usage: release-db.sh up|down" >&2
    exit 1
    ;;
esac
