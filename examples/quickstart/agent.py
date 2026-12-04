"""The 5-minute quickstart agent, in Python.

pnpm hennesey dev                      # terminal 1
pip install -e packages/sdk-py         # once
python examples/quickstart/agent.py    # terminal 2
"""
import time

from hennesey import Hennesey

hn = Hennesey()  # local mode by default; set HENNESEY_URL for cloud mode
run = hn.start_run()
print(f"run {run.id} holds lease {run.lease['lease_id']} on sandbox {run.sandbox_id}")

run.write_file("hello.txt", "hello from my python agent\n", idempotency_key=f"{run.id}:hello")
first = run.effect("send-welcome-email", {"to": "ada@example.com"}, lambda p: {"message_id": f"msg_{time.time_ns()}"},
                   idempotency_key=f"{run.id}:welcome-email", irreversible=True)
again = run.effect("send-welcome-email", {"to": "ada@example.com"}, lambda p: 1 / 0, idempotency_key=f"{run.id}:welcome-email")
print("email sent once:", first == again)
run.checkpoint("after-email")
for e in hn.journal(run.id):
    print(f"  {e['seq']:>2}  {e['name']:<24} {e['state']:<10} {e['idempotency_key']}")
run.complete()
