#!/bin/bash
# PR 7 gate runner — EN/ZH stratum on scratch Postgres.
# Pattern follows scripts/pathb-online/run_gate.sh (PR 5).
set -e
DATA_DIR="${DATA_DIR:-$HOME/workspace/review-scratch/smart-bookstore-p4-data}"
exec "$DATA_DIR/venv/bin/python" "$(dirname "$0")/gate.py"
