#!/usr/bin/env bash
# PR 5 gate wrapper: runs gate.py against the scratch Postgres
# (PR 4 cluster defaults: 127.0.0.1:54331, user nobody — bootstrap it
# first with the data dir's pg_bootstrap.sh if it is not running).
# Override with PATHB_GATE_ADMIN. Never point this at a live database:
# the gate DROPS and recreates the sb_pr5_gate database.
set -euo pipefail
cd "$(dirname "$0")"
PYTHON="${PATHB_GATE_PYTHON:-$HOME/workspace/review-scratch/smart-bookstore-p4-data/venv/bin/python}"
exec "$PYTHON" gate.py
