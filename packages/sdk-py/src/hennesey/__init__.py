"""Hennesey Python SDK.

Existing orchestrators treat the sandbox as an external side effect. We own the
sandbox-to-orchestrator contract. Temporal can't easily absorb this without breaking
their abstraction model.
"""
from .adapters import LocalAdapter, MockAdapter, SandboxAdapter, create_adapter
from .client import (
    BUILTIN_RECONCILERS,
    ApprovalHandle,
    Hennesey,
    Inbox,
    Run,
    TaskQueue,
    Workspace,
    fs_delete_reconciler,
    fs_write_reconciler,
    http_reconciler,
)
from .config import load_config
from .errors import (
    ApprovalDenied,
    ApprovalExpired,
    AuthorityRevoked,
    EffectUncertain,
    HenneseyError,
    IdempotencyConflict,
    LeaseConflict,
    LeaseLost,
    LeaseNotClaimable,
    LeaseNotFound,
    OutcomeUnknown,
    ProviderUnavailable,
    ResourceLocked,
    TaskLost,
    Forbidden,
    RateLimited,
    PlanLimitExceeded,
    Unauthorized,
    ValidationError,
    WriteConflict,
)
from .merge import three_way_merge

__version__ = "0.5.0"

__all__ = [
    "Hennesey", "Run", "Workspace", "TaskQueue", "Inbox", "ApprovalHandle",
    "LocalAdapter", "MockAdapter", "SandboxAdapter", "create_adapter", "load_config", "three_way_merge",
    "BUILTIN_RECONCILERS", "fs_write_reconciler", "fs_delete_reconciler", "http_reconciler",
    "HenneseyError", "LeaseConflict", "LeaseLost", "LeaseNotFound", "LeaseNotClaimable", "WriteConflict", "ResourceLocked",
    "AuthorityRevoked", "ApprovalDenied", "ApprovalExpired", "TaskLost", "IdempotencyConflict", "OutcomeUnknown",
    "ProviderUnavailable", "ValidationError", "Unauthorized", "Forbidden", "RateLimited", "PlanLimitExceeded",
    "EffectUncertain",
]
