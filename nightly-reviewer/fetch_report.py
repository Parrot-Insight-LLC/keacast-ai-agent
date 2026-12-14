"""Retrieve output files (the report) from a completed session.

Usage: python fetch_report.py <session_id>
Downloads /mnt/session/outputs/* for that session into reports/.
"""
import os
import sys
import pathlib

import anthropic

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, ValueError):
    pass

session_id = sys.argv[1] if len(sys.argv) > 1 else os.environ["SESSION_ID"]
client = anthropic.Anthropic()

reports = pathlib.Path("reports")
reports.mkdir(exist_ok=True)

files = client.beta.files.list(scope_id=session_id, betas=["managed-agents-2026-04-01"])
data = list(files.data)
if not data:
    print("No output files found for", session_id)
else:
    for f in data:
        out = reports / os.path.basename(f.filename)
        client.beta.files.download(f.id).write_to_file(str(out))
        print("Saved:", out)
