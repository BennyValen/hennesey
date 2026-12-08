"""Lost answers (found by the chaos suite in bench/chaos): same cases as tests/failure-injection/lost-answers.test.ts."""
from __future__ import annotations

import pytest
from conftest import FAST

from hennesey import EffectUncertain, MockAdapter, OutcomeUnknown, ProviderUnavailable


def lose_answers(hn, match, times, lose="answer"):
    """Fail the next `times` matching requests: "answer" delivers each and drops the reply, "request" never sends it."""
    real = hn.http.request
    state = {"left": times, "lost": 0}

    def request(method, path, body=None, **kw):
        hit = state["left"] > 0 and match(method, path)
        if hit:
            state["left"] -= 1
            state["lost"] += 1
            if lose == "request":
                raise ProviderUnavailable("the request was lost")
        res = real(method, path, body, **kw)
        if hit:
            raise ProviderUnavailable("the answer was lost")
        return res

    hn.http.request = request
    return state


def test_uncertain_charge_that_happened_is_reconciled_not_repeated(hn_factory):
    charges: list[str] = []
    hn = hn_factory(adapter=MockAdapter())
    hn.register_reconciler("card", lambda entry, run: {"result": "happened", "outcome": {"id": "reconciled"}} if entry["idempotency_key"] in charges else {"result": "not_happened"})
    run = hn.start_run(lease=FAST)

    def charge(_p):
        charges.append("py-order-1:charge")
        if len(charges) == 1:
            raise EffectUncertain("the terminal did not answer")
        return {"id": "ch_x"}

    assert run.effect("charge", {}, charge, idempotency_key="py-order-1:charge", effect_type="card") == {"id": "reconciled"}
    run.effect("charge", {}, charge, idempotency_key="py-order-1:charge", effect_type="card")
    assert charges == ["py-order-1:charge"]
    entry = hn.journal(run.id)[0]
    assert entry["state"] == "confirmed" and entry["resolved_by"] == "reconciler"
    run.complete()


def test_uncertain_without_reconciler_asks_a_human(hn_factory):
    hn = hn_factory(adapter=MockAdapter())
    run = hn.start_run(lease=FAST)

    def charge(_p):
        raise EffectUncertain("no answer")

    with pytest.raises(OutcomeUnknown):
        run.effect("charge", {}, charge, idempotency_key="py-order-3:charge", effect_type="payment-without-reconciler")
    assert hn.journal(run.id)[0]["state"] == "unknown"
    assert [a["action"] for a in hn.list_approvals(run_id=run.id)] == ["hennesey.reconcile.charge"]
    run.stop()


def test_lost_outcome_answers_are_recorded_again_on_retry(hn_factory):
    charges: list[str] = []
    hn = hn_factory(adapter=MockAdapter())
    run = hn.start_run(lease=FAST)
    lost = lose_answers(hn, lambda m, p: m == "POST" and p.endswith("/outcome"), 1, lose="request")

    def charge(_p):
        charges.append("c")
        return {"id": "ch_1"}

    with pytest.raises(ProviderUnavailable):
        run.effect("charge", {}, charge, idempotency_key="py-order-4:charge")
    assert lost["lost"] == 1
    assert hn.journal(run.id)[0]["state"] == "pending"
    assert run.effect("charge", {}, charge, idempotency_key="py-order-4:charge") == {"id": "ch_1"}
    assert charges == ["c"]
    assert hn.journal(run.id)[0]["state"] == "confirmed"
    run.complete()


def test_lost_intent_answer_runs_the_effect_once_on_retry(hn_factory):
    charges: list[str] = []
    hn = hn_factory(adapter=MockAdapter())
    run = hn.start_run(lease=FAST)
    lose_answers(hn, lambda m, p: m == "POST" and p == "/v1/journal", 1)

    def charge(_p):
        charges.append("c")
        return {"id": "ch_1"}

    with pytest.raises(ProviderUnavailable):
        run.effect("charge", {}, charge, idempotency_key="py-order-5:charge")
    assert charges == []
    assert hn.journal(run.id)[0]["state"] == "pending"
    assert run.effect("charge", {}, charge, idempotency_key="py-order-5:charge") == {"id": "ch_1"}
    assert charges == ["c"]
    run.complete()


def test_retry_looks_again_before_running(hn_factory):
    """Found by the chaos suite (2026-12-08): a frozen earlier owner's charge can land after the entry was
    marked failed. A retry asks the reconciler first and does not charge again."""
    charges: list[str] = []
    hn = hn_factory(adapter=MockAdapter())
    hn.register_reconciler("card", lambda entry, run: {"result": "happened", "outcome": {"id": "late"}} if entry["idempotency_key"] in charges else {"result": "not_happened"})
    run = hn.start_run(lease=FAST)
    calls = {"n": 0}

    def charge(_p):
        calls["n"] += 1
        raise RuntimeError("terminal said 500")

    with pytest.raises(RuntimeError):
        run.effect("charge", {}, charge, idempotency_key="py-order-9:charge", effect_type="card")
    charges.append("py-order-9:charge")  # the late request of a frozen earlier owner arrives
    assert run.effect("charge", {}, charge, idempotency_key="py-order-9:charge", effect_type="card") == {"id": "late"}
    assert calls["n"] == 1
    assert hn.journal(run.id)[0]["state"] == "confirmed"
    run.complete()
