"""Hennesey errors. Mirrors the error codes of the control plane and the TypeScript SDK."""
from __future__ import annotations

from typing import Any


class HenneseyError(Exception):
    code = "InternalError"

    def __init__(self, message: str, details: dict[str, Any] | None = None, status: int = 500,
                 why: str = "", fix: str = "", retry_safe: bool = False, docs_url: str = ""):
        super().__init__(message)
        self.message = message
        self.details = details or {}
        self.status = status
        #: Why this happens, what to do, whether resending the same request is safe (from the error catalog).
        self.why = why
        self.fix = fix
        self.retry_safe = retry_safe
        self.docs_url = docs_url

    def __repr__(self) -> str:  # pragma: no cover
        return f"{self.__class__.__name__}({self.message!r})"


def _make(name: str) -> type[HenneseyError]:
    return type(name, (HenneseyError,), {"code": name})


LeaseConflict = _make("LeaseConflict")
"""Another worker holds the lease. ``details['expires_at']`` says when it could become free."""
LeaseLost = _make("LeaseLost")
"""You no longer own this lease. Stop acting."""
LeaseNotFound = _make("LeaseNotFound")
LeaseNotClaimable = _make("LeaseNotClaimable")
LeaseTampered = _make("LeaseTampered")
WriteConflict = _make("WriteConflict")
ResourceLocked = _make("ResourceLocked")
AuthorityRevoked = _make("AuthorityRevoked")
ApprovalDenied = _make("ApprovalDenied")
ApprovalExpired = _make("ApprovalExpired")
TaskLost = _make("TaskLost")
IdempotencyConflict = _make("IdempotencyConflict")
OutcomeUnknown = _make("OutcomeUnknown")
ProviderUnavailable = _make("ProviderUnavailable")
InvalidTransition = _make("InvalidTransition")
NotFound = _make("NotFound")
ValidationError = _make("ValidationError")
Unauthorized = _make("Unauthorized")
Forbidden = _make("Forbidden")
RateLimited = _make("RateLimited")
# The plan does not allow this NEW work (limit used up or feature not in the plan). Running work is never refused.
PlanLimitExceeded = _make("PlanLimitExceeded")
# The local server does not provide this feature: it is part of the hosted service (details["feature"]).
HostedOnly = _make("HostedOnly")
InternalError = _make("InternalError")

class EffectUncertain(Exception):
    """Raise from an effect function when you cannot tell whether the action happened.

    The request was sent but no answer came back (a timeout, a reset connection). The journal entry
    is marked ``unknown`` and the effect's reconciler decides; without one, a human is asked.
    Recording a failure instead would make a retry run the action a second time.

    Example::

        def charge(order):
            try:
                return payments.charge(order)
            except TimeoutError as e:
                raise EffectUncertain("the payment API did not answer") from e
    """

    uncertain = True


def is_uncertain(err: BaseException) -> bool:
    """True for EffectUncertain and for any exception with ``uncertain = True``."""
    return isinstance(err, EffectUncertain) or getattr(err, "uncertain", False) is True


_BY_CODE = {
    c.code: c
    for c in [
        LeaseConflict, LeaseLost, LeaseNotFound, LeaseNotClaimable, LeaseTampered, WriteConflict,
        ResourceLocked, AuthorityRevoked, ApprovalDenied, ApprovalExpired, TaskLost, IdempotencyConflict,
        OutcomeUnknown, ProviderUnavailable, InvalidTransition, NotFound, ValidationError, Unauthorized, Forbidden, RateLimited, PlanLimitExceeded, HostedOnly, InternalError,
    ]
}


def error_from_json(body: Any, status: int = 500) -> HenneseyError:
    err = body.get("error") if isinstance(body, dict) else None
    if isinstance(err, dict) and err.get("code") in _BY_CODE:
        return _BY_CODE[err["code"]](err.get("message", err["code"]), err.get("details") or {}, status,
                                     why=err.get("why", ""), fix=err.get("fix", ""),
                                     retry_safe=bool(err.get("retry_safe", False)), docs_url=err.get("docs_url", ""))
    msg = err.get("message") if isinstance(err, dict) else f"Unexpected response from control plane (HTTP {status})"
    return InternalError(msg or "error", {"body": body}, status)
