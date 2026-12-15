"""Optional hosted access. No collection names, types or user credentials leave sync."""

import json
import os
import re
from contextlib import contextmanager
from datetime import timedelta
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from urllib.parse import urlsplit

from django.db import transaction
from django.db.models import Count, Q, Sum
from django.db.models.functions import Length
from django.utils import timezone

from etebase_server.django import models

from .exceptions import HttpError, PermissionDenied

LIMIT = 25 * 1024 * 1024


def enabled():
    return "ETEBASE_HOSTED_PLAN_URL" in os.environ or "ETEBASE_HOSTED_PLAN_TOKEN" in os.environ


def unavailable():
    return HttpError("hosted_unavailable", "Could not verify hosted access.", status_code=503)


def plan(principal):
    if not enabled():
        return "legacy"
    token = os.environ.get("ETEBASE_HOSTED_PLAN_TOKEN", "")
    try:
        url = urlsplit(os.environ.get("ETEBASE_HOSTED_PLAN_URL", ""))
        if (
            url.scheme not in ("http", "https") or not url.hostname or url.username is not None
            or url.query or url.fragment or url.path != "/internal/hosted-access"
            or not re.fullmatch("[0-9a-f]{64}", token)
        ):
            raise unavailable()
        # A fixed private network peer. Never follow redirects or use ambient proxy credentials.
        connection = (HTTPSConnection if url.scheme == "https" else HTTPConnection)(url.hostname, url.port, timeout=5)
        try:
            connection.request(
                "POST", url.path, json.dumps({"principal": str(principal)}),
                {"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            )
            response = connection.getresponse()
            if response.status == 200:
                match = re.fullmatch(rb'\s*\{\s*"plan"\s*:\s*"(legacy|free|premium)"\s*}\s*', response.read(129))
                if match and len(match[0]) <= 128:
                    return match[1].decode()
        finally:
            connection.close()
    except (HTTPException, OSError, ValueError):
        pass
    raise unavailable()


def limited():
    return PermissionDenied("hosted_limit", "This action exceeds your hosted plan.")


def require_sharing(*principals):
    if enabled() and any(plan(pk) == "free" for pk in dict.fromkeys(principals)):
        raise limited()


def live(owner_id):
    return models.Collection.objects.filter(
        owner_id=owner_id, main_item__revisions__current=True, main_item__revisions__deleted=False
    )


def selections(user_id):
    # The server can compare opaque identifiers only. Never infer which type is a notebook or calendar.
    rows = models.CollectionMember.objects.filter(
        user_id=user_id, collection__main_item__revisions__current=True, collection__main_item__revisions__deleted=False
    ).order_by("-preferred", "pk").values_list("collection__uid", "collection__owner_id", "collectionType_id")
    owned, incoming, chosen = [], [], {}
    for uid, owner_id, kind in rows:
        if owner_id == user_id:
            owned.append(uid)
            chosen.setdefault(kind, uid)
        else:
            incoming.append(uid)
    return owned, incoming, list(chosen.values()) + incoming[:1]


def accessible(queryset, user_id):
    if not enabled():
        return queryset
    # Pausing a share must never create a removal tombstone. Owners keep export access.
    incoming = queryset.exclude(owner_id=user_id)
    owners = set(incoming.values_list("owner_id", flat=True))
    if not owners:
        return queryset.filter(owner_id=user_id)
    allowed = Q(owner_id__in=[pk for pk in owners if plan(pk) != "free"])
    if plan(user_id) == "free":
        allowed &= Q(uid__in=selections(user_id)[1][:1])
    return queryset.filter(Q(owner_id=user_id) | allowed)


def usage(owner_id):
    revisions = models.CollectionItemRevision.objects.filter(
        item__collection__in=live(owner_id), current=True, deleted=False
    )
    meta = revisions.aggregate(total=Sum(Length("meta")))["total"] or 0
    links = models.RevisionChunkRelation.objects.filter(revision__in=revisions)
    chunks = models.CollectionItemChunk.objects.filter(pk__in=links.values("chunk_id"))
    sizes = chunks.aggregate(total=Sum("byte_size"), chunks=Count("pk"), known=Count("byte_size"))
    # Run backfill_chunk_sizes before activation. Never stat historical files under the sync lock.
    if sizes["known"] != sizes["chunks"]:
        raise unavailable()
    return meta + (sizes["total"] or 0)


def stage(chunk, size):
    now = timezone.now()
    staged = models.CollectionItemChunk.objects.filter(
        collection__owner_id=chunk.collection.owner_id, staged_until__isnull=False, revisions_relation__isnull=True
    )
    for expired in staged.filter(staged_until__lte=now):
        expired.delete()
        transaction.on_commit(lambda file=expired.chunkFile: file.delete(save=False), robust=True)
    if size == 0 or (staged.aggregate(total=Sum("byte_size"))["total"] or 0) + size > LIMIT:
        raise limited()
    chunk.staged_until = now + timedelta(hours=24)


@contextmanager
def write(user_id, uid, *, deleting=False, creating=False, staging=False):
    # Never wait on Billing under the global sync lock. All clients share the same commit-order lock,
    # including standalone chunk uploads, so allowance checks see the previous writer's commit.
    free = plan(user_id) == "free"
    files = []
    with models.stoken_write_transaction():
        if not free:
            yield None
            return
        owned, incoming, editable = selections(user_id)
        if uid in incoming and uid not in editable:
            raise limited()
        if uid in owned and uid not in editable and not deleting:
            raise limited()
        if staging and uid not in editable:
            raise limited()
        before = 0 if staging or uid in incoming else usage(user_id)
        try:
            yield files
            if staging or uid in incoming:
                return
            if creating or uid not in owned:
                # Includes restoring a previously deleted main item. An older id must not
                # implicitly displace a newer live collection of the same type.
                active = models.CollectionMember.objects.filter(user_id=user_id, collection__in=live(user_id))
                current = active.filter(collection__uid=uid).first()
                if not current or active.filter(collectionType_id=current.collectionType_id).exclude(pk=current.pk).exists():
                    raise limited()
            if usage(user_id) > max(before, LIMIT):
                raise limited()
        except Exception:
            # File storage is not transactional. Only remove files newly written by this request.
            for file in files:
                file.delete(save=False)
            raise
