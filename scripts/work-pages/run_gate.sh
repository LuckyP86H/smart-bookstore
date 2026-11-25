#!/usr/bin/env bash
# PR 6 gate wrapper: runs gate.py against the scratch Postgres
# (PR 4 cluster defaults: 127.0.0.1:54331, user nobody — bootstrap it
# first with the data dir's pg_bootstrap.sh if it is not running).
# Override with WORK_GATE_ADMIN. Never point this at a live database:
# the gate DROPS and recreates the sb_pr6_gate database.
set -euo pipefail
cd "$(dirname "$0")"
PYTHON="${WORK_GATE_PYTHON:-$HOME/workspace/review-scratch/smart-bookstore-p4-data/venv/bin/python}"
exec "$PYTHON" gate.py
