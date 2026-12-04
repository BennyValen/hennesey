"""Python worker processes for the failure scenarios (killed for real by the tests)."""
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
from hennesey import Hennesey, LocalAdapter  # noqa: E402

FAST = {"ttl_ms": 1500, "heartbeat_interval_ms": 300, "transfer_grace_period_ms": 8000}
env = os.environ
hn = Hennesey(url=env["HENNESEY_URL"], api_key=env["HENNESEY_API_KEY"], config=False,
              adapter=LocalAdapter(root=env["SANDBOX_ROOT"]), worker_id=env.get("WORKER_ID"), poll_interval=0.1)
run = hn.start_run(run_id=env["RUN_ID"], lease=FAST)
print(f"RUN_STARTED {run.id} {run.sandbox_id}", flush=True)
mode = env["MODE"]

if mode == "crash_after_charge":
    def crash(entry):
        print("EXECUTED_NOW_CRASHING", flush=True)
        os._exit(137)  # hard crash: no cleanup, no outcome recorded
    run.faults["after_execute"] = crash
    run.http_effect("charge-card", url=env["PAYMENTS_URL"], body={"amount": 4200}, idempotency_key="py-order-42")
elif mode == "job":
    run.write_file("step1.txt", "one", idempotency_key=f"{run.id}:step1")
    run.checkpoint("after-step-1")
    print("CHECKPOINT_DONE", flush=True)

    def hang(entry):
        print("STEP2_EXECUTED", flush=True)
        time.sleep(3600)
    run.faults["after_execute"] = hang
    run.write_file("step2.txt", "two", idempotency_key=f"{run.id}:step2")
elif mode == "approval":
    h = run.request_approval("deploy.production", {"version": "9"}, request_key="py-deploy")
    print(f"WAITING {h.id}", flush=True)
    h.wait()
print("UNREACHABLE", flush=True)
