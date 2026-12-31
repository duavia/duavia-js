#!/usr/bin/env python3
from pathlib import Path
from runpy import run_path

if __name__ == "__main__":
    root = Path(__file__).resolve().parent
    run_path(str(root / "core/deploy/native/edition.py"))["main"](root, "js")
