"""Authenticated native routes and their durable effects across plan changes."""

from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest
from django.core.management import call_command
from django.utils import timezone

from etebase_server.django import models
from etebase_server.fastapi import hosted, test_list_limits
from etebase_server.fastapi.conftest import decode_response, msgpack_post
from etebase_server.fastapi.exceptions import HttpError
from etebase_server.fastapi.routers.hosted_plan import router
from etebase_server.fastapi.routers.test_invitation_lifecycle import _invite
from etebase_server.fastapi.test_list_limits import COLLECTION_PREFIX, _add_collection, _token, _uid

client = test_list_limits.client
PLAN = "/api/v1/hosted-plan/"


@pytest.fixture
def account(client, user_factory, monkeypatch, tmp_path, settings):
    settings.MEDIA_ROOT = str(tmp_path)
    owner = user_factory()
    plans = {owner.pk: "free"}
    monkeypatch.setattr(hosted, "enabled", lambda: True)
    monkeypatch.setattr(hosted, "plan", plans.__getitem__)
    client.app.include_router(router, prefix=PLAN.rstrip("/"))
    return owner, {"Authorization": f"Token {_token(owner)}"}, plans


def item(uid, meta=b"{}", chunks=(), deleted=False):
    return {
        "uid": uid, "version": 1,
        "content": {"uid": _uid("rev"), "meta": meta, "deleted": deleted, "chunks": chunks},
    }


def create(client, headers, uid, kind=b"opaque"):
    return msgpack_post(client, COLLECTION_PREFIX + "/", {
        "collectionType": kind, "collectionKey": b"key", "item": item(uid),
    }, headers=headers)


def batch(client, headers, uid, items, route="batch"):
    return msgpack_post(client, f"{COLLECTION_PREFIX}/{uid}/item/{route}/", {"items": items}, headers=headers)


def limited(response):
    assert response.status_code == 403
    assert decode_response(response)["code"] == "hosted_limit"


def test_internal_access_contract(monkeypatch):
    monkeypatch.delenv("ETEBASE_HOSTED_PLAN_URL", raising=False)
    monkeypatch.delenv("ETEBASE_HOSTED_PLAN_TOKEN", raising=False)
    assert hosted.plan(7) == "legacy"
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_URL", "http://billing/internal/hosted-access")
    with pytest.raises(HttpError):
        hosted.plan(7)
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_TOKEN", "a" * 64)
    peer = Mock()
    monkeypatch.setattr(hosted, "HTTPConnection", Mock(return_value=peer))
    reply = peer.getresponse.return_value
    reply.status = 200
    reply.read.return_value = b'{"plan":"free"}'
    assert hosted.plan(7) == "free"
    peer.request.assert_called_once_with(
        "POST", "/internal/hosted-access", '{"principal": "7"}',
        {"Authorization": "Bearer " + "a" * 64, "Content-Type": "application/json"},
    )
    for status, body in [(503, b'{"plan":"premium"}'), (200, b'{"plan":"free","plan":"premium"}'), (200, b'{}')]:
        reply.status = status
        reply.read.return_value = body
        with pytest.raises(HttpError) as error:
            hosted.plan(7)
        assert error.value.status_code == 503


@pytest.mark.parametrize("route", ["batch", "transaction"])
def test_quota_counts_live_deduplicated_chunks_and_rolls_back(client, account, monkeypatch, tmp_path, route):
    owner, headers, _ = account
    col = _add_collection(owner)
    monkeypatch.setattr(hosted, "LIMIT", 10)
    chunk, uid = _uid("chunk"), _uid("item")
    linked = item(uid, chunks=[(chunk, b"123456"), (chunk, None)])
    assert batch(client, headers, col.uid, [linked], route).status_code == 200
    status = client.get(PLAN, headers=headers)
    assert status.headers["cache-control"] == "no-store"
    assert status.json() == {
        "plan": "free", "storagePercent": 100, "ownedCollections": [col.uid],
        "incomingCollections": [], "editableCollections": [col.uid],
    }
    files = set(path for path in tmp_path.rglob("*") if path.is_file())
    limited(batch(client, headers, col.uid, [item(_uid("item"), chunks=[(_uid("chunk"), b"1")])], route))
    assert set(path for path in tmp_path.rglob("*") if path.is_file()) == files
    assert col.items.count() == 2
    assert col.chunks.count() == 1
    col.chunks.update(byte_size=None)
    assert client.get(PLAN, headers=headers).status_code == 503
    call_command("backfill_chunk_sizes")
    assert hosted.usage(owner.pk) == 10
    tombstone = item(uid, deleted=True)
    tombstone["etag"] = linked["content"]["uid"]
    assert batch(client, headers, col.uid, [tombstone], route).status_code == 200
    assert client.get(PLAN, headers=headers).json()["storagePercent"] == 20
    assert col.chunks.count() == 1


def test_staging_expires_separately_and_cannot_bypass_live_limit(client, account, monkeypatch):
    owner, headers, _ = account
    col = _add_collection(owner)
    monkeypatch.setattr(hosted, "LIMIT", 8)

    def upload(uid):
        return client.put(f"{COLLECTION_PREFIX}/{col.uid}/item/{col.uid}/chunk/{uid}/", headers=headers, content=b"123456")

    first, second = _uid("chunk"), _uid("chunk")
    assert upload(first).status_code == 201
    limited(upload(second))
    col.chunks.update(staged_until=timezone.now())
    assert upload(second).status_code == 201
    assert col.chunks.get().uid == second
    limited(batch(client, headers, col.uid, [item(_uid("item"), chunks=[(second, None)])]))
    assert col.chunks.get().staged_until is not None
    assert hosted.usage(owner.pk) == 2


def test_same_type_restore_and_reversible_selection(client, account):
    owner, headers, plans = account
    first, second = _uid("col"), _uid("col")
    assert create(client, headers, first).status_code == 201
    limited(create(client, headers, second))
    assert batch(client, headers, first, [item(first, deleted=True)]).status_code == 200
    assert create(client, headers, second).status_code == 201
    limited(batch(client, headers, first, [item(first)]))
    plans[owner.pk] = "premium"
    assert batch(client, headers, first, [item(first)]).status_code == 200
    plans[owner.pk] = "free"
    limited(batch(client, headers, second, [item(_uid("item"))]))
    assert client.post(PLAN, json={"editableCollection": second}, headers=headers).status_code == 204
    assert batch(client, headers, second, [item(_uid("item"))]).status_code == 200
    limited(batch(client, headers, first, [item(_uid("item"))]))
    assert client.get(f"{COLLECTION_PREFIX}/{first}/", headers=headers).status_code == 200


def test_incoming_limit_and_suspension_without_removal(client, account, user_factory):
    user, headers, plans = account
    owner = user_factory("sender", "sender@example.com")
    plans[owner.pk] = "premium"
    first, second = _add_collection(owner), _add_collection(owner)

    def accept(col):
        invitation = _invite(col.members.get(user=owner), user)
        return msgpack_post(client, f"/api/v1/invitation/incoming/{invitation.uid}/accept/",
                            {"collectionType": b"opaque", "encryptionKey": b"key"}, headers=headers)

    assert accept(first).status_code == 201
    limited(accept(second))
    plans[owner.pk] = "free"
    limited(client.get(f"{COLLECTION_PREFIX}/{first.uid}/", headers=headers))
    response = client.get(COLLECTION_PREFIX + "/", headers=headers)
    assert decode_response(response)["data"] == []
    assert first.members.filter(user=user).exists()
    assert not models.CollectionMemberRemoved.objects.filter(user=user).exists()
    plans[owner.pk] = "premium"
    assert client.get(f"{COLLECTION_PREFIX}/{first.uid}/", headers=headers).status_code == 200


@pytest.mark.postgres_only
def test_simultaneous_writers_cannot_spend_the_same_allowance(client, account, monkeypatch):
    owner, headers, _ = account
    cols = [_add_collection(owner), _add_collection(owner)]
    monkeypatch.setattr(hosted, "LIMIT", 6)

    def send(col):
        return batch(client, headers, col.uid, [item(_uid("item"))]).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(send, cols)) == [200, 403]
    assert hosted.usage(owner.pk) == 6
