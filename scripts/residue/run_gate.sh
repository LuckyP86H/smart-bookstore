#!/usr/bin/env bash
# WP-9A gate wrapper. Bundles the offline driver (the REAL residue.ts,
# pathb.ts assertIdentity and sweep.ts runSweep, through db/client.ts)
# with the repo's own esbuild, then runs gate.py against a scratch
# Postgres. Never point this at a live database: the gate DROPS and
# recreates sb_wp9a_gate / sb_wp9a_gate_b / sb_wp9a_gate_c /
# sb_wp9a_gate_d, and refuses
# any host other than 127.0.0.1 / localhost.
#
# Scratch cluster: either bring your own (RESIDUE_GATE_ADMIN), or let
# this script start one with RESIDUE_GATE_BOOTSTRAP=1 (initdb under
# RESIDUE_GATE_PGDATA, port 55431, TCP only; stopped again on exit).
#
#   RESIDUE_GATE_PYTHON  python with psycopg (default: python3)
#   RESIDUE_GATE_PGBIN   Postgres bin dir (default: /opt/homebrew/opt/postgresql@18/bin)
#   RESIDUE_GATE_PGDATA  data dir for the bootstrap (default: ${TMPDIR:-/tmp}/sb-wp9a-pg)
set -euo pipefail
cd "$(dirname "$0")"
REPO="$(cd ../.. && pwd)"
PYTHON="${RESIDUE_GATE_PYTHON:-python3}"
PGBIN="${RESIDUE_GATE_PGBIN:-/opt/homebrew/opt/postgresql@18/bin}"
PGDATA_DIR="${RESIDUE_GATE_PGDATA:-${TMPDIR:-/tmp}/sb-wp9a-pg}"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

if [ "${RESIDUE_GATE_BOOTSTRAP:-0}" = "1" ]; then
  if [ ! -f "$PGDATA_DIR/PG_VERSION" ]; then
    "$PGBIN/initdb" -D "$PGDATA_DIR" -U postgres -A trust >/dev/null
  fi
  "$PGBIN/pg_ctl" -D "$PGDATA_DIR" -l "$PGDATA_DIR.log" -w \
    -o "-p 55431 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" start >/dev/null
  trap '"$PGBIN/pg_ctl" -D "$PGDATA_DIR" -m fast stop >/dev/null; rm -rf "$OUT"' EXIT
fi

"$REPO/node_modules/.bin/esbuild" "$REPO/scripts/residue/derive_driver.ts" \
  --bundle --platform=node --format=esm --log-level=warning \
  --outfile="$OUT/residue-driver.mjs"

RESIDUE_GATE_DRIVER="$OUT/residue-driver.mjs" "$PYTHON" gate.py
