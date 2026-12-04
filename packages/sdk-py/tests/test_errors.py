"""Server errors are rebuilt as typed exceptions, including the plan limit (HTTP 402)."""
from hennesey import PlanLimitExceeded, RateLimited
from hennesey.errors import InternalError, error_from_json


def test_plan_limit_is_rebuilt_with_details():
    body = {"error": {"code": "PlanLimitExceeded", "message": "The Free plan includes 1 project(s).",
                      "details": {"metric": "projects", "limit": 1, "upgrade_url": "/app/billing"}}}
    e = error_from_json(body, 402)
    assert isinstance(e, PlanLimitExceeded)
    assert e.details["metric"] == "projects"
    assert e.status == 402


def test_unknown_codes_fall_back_to_internal_error():
    assert isinstance(error_from_json({"error": {"code": "RateLimited", "message": "slow down"}}, 429), RateLimited)
    assert isinstance(error_from_json({"error": {"code": "Nope", "message": "?"}}, 500), InternalError)


def test_errors_carry_why_fix_and_retry_safety():
    body = {"error": {"code": "LeaseLost", "message": "stale", "why": "w", "fix": "f", "retry_safe": False,
                      "docs_url": "https://example.test/docs/errors#lease-lost", "details": {}}}
    e = error_from_json(body, 409)
    assert (e.why, e.fix, e.retry_safe) == ("w", "f", False)
    assert e.docs_url.endswith("#lease-lost")
