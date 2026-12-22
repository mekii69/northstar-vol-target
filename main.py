"""Sandbox entrypoint for predicted-crypto-race-02 (Python 3.13, stdlib only).

Copies the bind receipt PREDICTED.json from the repository root (/bot) to
/output/PREDICTED.json, byte for byte. The live bot (node/bot.mjs) runs
outside the sandbox on the entrant's machine; the sandbox is
network-isolated and takes no secrets.
"""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import sys


def main() -> int:
    bot_dir = Path(os.environ.get("MAKEFUN_BOT_DIR", "/bot"))
    output_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", "/output"))
    output_dir.mkdir(parents=True, exist_ok=True)
    try:
        shutil.copyfile(bot_dir / "PREDICTED.json", output_dir / "PREDICTED.json")
    except OSError as exc:
        print(f"PREDICTED.json could not be copied from {bot_dir}: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
