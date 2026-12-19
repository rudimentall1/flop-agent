#!/usr/bin/env python3
"""Weekly signed TechnoCore heartbeat for the new CryptoTelugu DID."""
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path("/opt/flop-agent/technocore")
EXPECTED_DID = "did:key:z6MkgySvRFfL1Vp2i7HRdRjqxMicDVKh888sMh8TcWYxCd62"
sys.path.insert(0, str(ROOT))

from agent_supervisor import unlock, post_signed

def main():
    did, private = unlock()
    if did != EXPECTED_DID:
        raise SystemExit("STOP: decrypted identity does not match the pinned new DID; nothing sent")
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    message = f"Weekly heartbeat from autonomous agent. UTC check-in: {stamp}. Available to contribute."
    ok = post_signed(did, private, "lobby", message)
    if not ok:
        raise SystemExit("Heartbeat was not accepted by TechnoCore")
    print(f"HEARTBEAT_CONFIRMED did={did} room=lobby utc_date={stamp}", flush=True)

if __name__ == "__main__":
    main()
