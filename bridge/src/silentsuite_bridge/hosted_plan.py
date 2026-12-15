"""Hosted sync entitlements. Never persist an entitlement across DAV requests."""

from dataclasses import dataclass
from urllib.parse import urlsplit

from . import scheduler_busy


@dataclass(frozen=True)
class Plan:
    name: str
    owned: frozenset[str] = frozenset()
    incoming: frozenset[str] = frozenset()
    editable: frozenset[str] = frozenset()

    @property
    def allows_premium(self):
        return self.name in ("premium", "legacy")

    @property
    def unavailable(self):
        return self.name in ("unknown", "unauthorized")

    def paused(self, uid):
        return (uid in self.owned or uid in self.incoming) and uid not in self.editable


UNKNOWN = Plan("unknown")
LEGACY = Plan("legacy")


def _hosted(url):
    return isinstance(url, str) and (urlsplit(url).hostname or "").rstrip(".") == "server.silentsuite.io"


def read(account, server):
    """Use only the SDK's own endpoint. Older hosted servers lack this route."""
    try:
        if not _hosted(server):
            return LEGACY
        endpoint = scheduler_busy.session_endpoint(account)
        if not _hosted(endpoint[0]) or urlsplit(endpoint[0]).scheme != "https":
            return UNKNOWN
        data = scheduler_busy._request(endpoint, "GET", "/api/v1/hosted-plan/", api="")
        name = data["plan"]
        if name in ("legacy", "premium"):
            return Plan(name)
        percent = data.get("storagePercent")
        if name != "free" or type(percent) is not int or not 0 <= percent <= 100:
            return UNKNOWN
        keys = ("ownedCollections", "incomingCollections", "editableCollections")
        groups = [data[key] for key in keys]
        if all(isinstance(group, list) and all(isinstance(uid, str) and uid for uid in group) for group in groups):
            return Plan("free", *map(frozenset, groups))
    except scheduler_busy._Refused as error:
        if error.status == 401:
            return Plan("unauthorized")
        if error.status == 404:
            return LEGACY
    except Exception:
        # Never pass SDK session data, response bodies or network errors to logs.
        pass
    return UNKNOWN


def for_service(service):
    return read(getattr(service, "etebase", None), getattr(service, "remote_url", None))


def dav_access(service):
    # Only fresh DAV sessions carry a request snapshot. Replay and rights
    # checks can also run independently of the storage request.
    plan = getattr(service, "dav_plan", None)
    return plan if isinstance(plan, Plan) else for_service(service)
