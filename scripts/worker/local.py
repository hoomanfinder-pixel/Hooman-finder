"""Single-host entry point. The OS releases the advisory lock even after SIGKILL."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys

if os.getenv("HF_WORKER_STOP"):
    sys.exit("Worker disabled")
root = Path(".worker")
root.mkdir(mode=0o700, exist_ok=True)
with (root / "lock").open("a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit("Worker busy")
    timeout = json.loads(Path("operations/policy.json").read_text())["deadlineSeconds"]
    # Keep the lock inherited by the child if its supervisor exits unexpectedly.
    sys.exit(subprocess.run(["node", "scripts/worker/run.mjs"], pass_fds=(lock.fileno(),),
                            env={"PATH": os.environ["PATH"]}, timeout=timeout).returncode)
