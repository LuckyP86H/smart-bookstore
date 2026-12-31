#!/usr/bin/env bash
# WP-9B gate wrapper. Never point this at a live database: the gate DROPS
# and recreates sb_wp9b_gate* and refuses any non-local host.
#
#   scripts/refresh/run_gate.sh                  small catalogue, known answers
#   scripts/refresh/run_gate.sh --slice DIR      real slice, simulated newer dump
#
# Uses the scratch cluster and settings of scripts/residue/run_gate.sh:
# RESIDUE_GATE_ADMIN, RESIDUE_GATE_PYTHON (needs psycopg 3 and pyarrow).
set -euo pipefail
cd "$(dirname "$0")"
exec "${RESIDUE_GATE_PYTHON:-python3}" gate.py "$@"
