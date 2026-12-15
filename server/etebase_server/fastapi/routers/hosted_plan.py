from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from etebase_server.django import models
from etebase_server.myauth.models import UserType

from .. import hosted
from ..db_hack import django_db_cleanup_decorator
from ..dependencies import get_authenticated_user
from ..request_limits import BoundedBodyRoute
from ..utils import PERMISSIONS_READ, PERMISSIONS_READWRITE

router = APIRouter(route_class=BoundedBodyRoute)


class Selection(BaseModel):
    editableCollection: str = Field(min_length=1, max_length=43)


@router.get("/", dependencies=PERMISSIONS_READ)
@django_db_cleanup_decorator
def status(user: UserType = Depends(get_authenticated_user)):
    plan = hosted.plan(user.pk)
    result = {"plan": plan}
    if plan == "free":
        owned, incoming, editable = hosted.selections(user.pk)
        result.update(
            storagePercent=min(100, 100 * hosted.usage(user.pk) // hosted.LIMIT),
            ownedCollections=owned, incomingCollections=incoming, editableCollections=editable,
        )
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.post("/", status_code=204, dependencies=PERMISSIONS_READWRITE)
@django_db_cleanup_decorator
def select(data: Selection, user: UserType = Depends(get_authenticated_user)):
    if hosted.plan(user.pk) != "free":
        raise hosted.limited()
    with models.stoken_write_transaction():
        members = models.CollectionMember.objects.filter(user=user)
        chosen = members.filter(
            collection__uid=data.editableCollection,
            collection__main_item__revisions__current=True,
            collection__main_item__revisions__deleted=False,
        ).select_related("collection").first()
        if chosen is None:
            raise hosted.limited()
        if chosen.collection.owner_id == user.pk:
            peers = members.filter(collection__owner=user, collectionType_id=chosen.collectionType_id)
        else:
            peers = members.exclude(collection__owner=user)
        peers.filter(preferred=True).update(preferred=False)
        chosen.preferred = True
        chosen.stoken = models.Stoken.objects.create()
        chosen.save(update_fields=["preferred", "stoken"])
    return Response(status_code=204, headers={"Cache-Control": "no-store"})
