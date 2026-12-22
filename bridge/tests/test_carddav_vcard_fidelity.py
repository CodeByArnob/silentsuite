"""A contact keeps its field values when it is served over CardDAV and saved back.

Real Radicale WSGI application, storage backend and local cache; the Etebase SDK
managers are scripted (``test_carddav_remote_delete_convergence``). The checks
compare unfolded wire text and stored text. Parsing the text with vobject again
would hide exactly the losses these tests look for.

Each case reads a book that also holds a healthy contact, because one card must
never cost the client the rest of the address book.
"""
import re
import xml.etree.ElementTree as ET

import pytest

from silentsuite_bridge import config
from tests.test_carddav_remote_delete_convergence import (
    COLLECTION_UID,
    _bridge,
    _remote_collection,
    _remote_item,
    _service,
)
from tests.test_macos_dav_discovery import (
    CARDDAV,
    DAV,
    USERNAME,
    _basic_auth,
    _request,
)
from tests.test_vcard_nickname_list import _call

CARD = "card.vcf"
HEALTHY = "healthy.vcf"
# base64 of b"synthetic-media-bytes"
MEDIA = "c3ludGhldGljLW1lZGlhLWJ5dGVz"


def _content(uid, line=None):
    lines = [f"UID:{uid}", "FN:Synthetic Person", "N:Person;Synthetic;;;"]
    if line is not None:
        name = _name(line)
        lines = [kept for kept in lines if _name(kept) != name] + [line]
    return "\r\n".join(["BEGIN:VCARD", "VERSION:3.0", *lines, "END:VCARD"]) + "\r\n"


def _name(line):
    return re.split("[;:]", line, maxsplit=1)[0].upper()


def _lines(text, name):
    """Unfolded content lines of one property; the case of ENCODING=b is free."""
    unfolded = re.sub(r"\r?\n[ \t]", "", text)
    return [
        re.sub(r";ENCODING=B(?=[;:])", ";ENCODING=b", line)
        for line in re.split(r"\r?\n", unfolded)
        if _name(line) == name
    ]


def _book(tmp_path, monkeypatch, line):
    app, database, user, remote, _direct = _bridge(tmp_path, monkeypatch)
    # On by default; it would decorate the served FN.
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", False)
    items = [
        _remote_item(
            f"remote-{uid}",
            content,
            meta={"name": uid, "dav_href": f"{uid}.vcf"},
            etag=f"etag-{uid}",
        )
        for uid, content in (("healthy", _content("healthy")), ("card", _content("card", line)))
    ]
    remote.queue_collection_page(_remote_collection("col-1"), stoken="list-1")
    remote.queue_item_page(*items, stoken="items-1")
    _service(database, user, remote).sync()
    return app, items[1]


def _multiget(app):
    """Return the status and each served href's vCard text, or None for invalid XML."""
    hrefs = "".join(
        f"<d:href>/{USERNAME}/{COLLECTION_UID}/{href}</d:href>" for href in (HEALTHY, CARD)
    )
    body = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<cr:addressbook-multiget xmlns:d="DAV:" xmlns:cr="urn:ietf:params:xml:ns:carddav">'
        f"<d:prop><d:getetag /><cr:address-data /></d:prop>{hrefs}</cr:addressbook-multiget>"
    ).encode()
    status, _headers, response_body = _request(
        app,
        f"/{USERNAME}/{COLLECTION_UID}/",
        method="REPORT",
        body=body,
        depth="1",
        auth=_basic_auth(),
    )
    if not status.startswith("207"):
        return status, {}
    try:
        root = ET.fromstring(response_body)
    except ET.ParseError:
        return status, None
    return status, {
        response.findtext(f"{DAV}href", "").rsplit("/", 1)[-1]: response.findtext(
            f".//{CARDDAV}address-data"
        )
        for response in root.findall(f"{DAV}response")
    }


def _observe_read(app, item, name):
    """Everything a client sees for the card, so a failure shows its whole effect."""
    stored = item.content
    multiget_status, served = _multiget(app)
    get_status, get_body = _call(app, "GET", CARD)
    return {
        "multiget": multiget_status[:3],
        "valid xml": served is not None,
        "healthy contact": "FN:Synthetic Person" in ((served or {}).get(HEALTHY) or ""),
        "multiget lines": _lines((served or {}).get(CARD) or "", name),
        "get": get_status[:3],
        "get lines": _lines(get_body, name) if get_status.startswith("200") else [],
        "stored unchanged": item.content == stored,
    }


def _intact(line):
    return {
        "multiget": "207",
        "valid xml": True,
        "healthy contact": True,
        "multiget lines": [line],
        "get": "200",
        "get lines": [line],
        "stored unchanged": True,
    }


# Lines that must arrive exactly as stored.
VERBATIM = [
    pytest.param("NOTE:Plain\\, escaped\\; text", id="control-escaped-note"),
    pytest.param("URL:https://example.test/map?q=1,2", id="comma-url"),
    pytest.param(f"KEY:data:application/octet-stream;base64,{MEDIA}", id="comma-key-data-uri"),
    pytest.param("PHOTO;VALUE=uri:https://example.test/a,b.jpg", id="comma-photo-uri"),
    pytest.param("GENDER:O;synthetic text", id="semicolon-gender"),
    pytest.param("TEL;VALUE=uri:tel:+12025550124;ext=32", id="semicolon-tel-extension"),
]

# (stored line, line a client must receive)
CONVERTED = [
    pytest.param("NOTE:one, two", "NOTE:one\\, two", id="comma-note"),
    pytest.param("FN:Person, Synthetic", "FN:Person\\, Synthetic", id="comma-fn"),
    *(
        pytest.param(
            f"{name};ENCODING=BASE64;TYPE=X-TEST:{MEDIA}",
            f"{name};ENCODING=b;TYPE=X-TEST:{MEDIA}",
            id=f"base64-label-{name.lower()}",
        )
        for name in ("PHOTO", "LOGO", "SOUND", "KEY")
    ),
    pytest.param("SOUND;ENCODING=b:%%%", "SOUND:%%%", id="tolerated-bad-base64"),
    pytest.param(
        # 16 base64 characters once ":" is ignored, so a lenient decoder accepts it.
        "PHOTO;ENCODING=b:file:///photos/ab",
        "PHOTO;VALUE=uri:file:///photos/ab",
        id="tolerated-file-uri",
    ),
    pytest.param(
        "NOTE;ENCODING=8BIT:Synthetic note", "NOTE;ENCODING=8BIT:Synthetic note", id="text-8bit"
    ),
    pytest.param(
        f"NOTE;ENCODING=BASE64:{MEDIA}", f"NOTE;ENCODING=BASE64:{MEDIA}", id="text-base64"
    ),
    pytest.param("NOTE;ENCODING=QUOTED-PRINTABLE:caf=E9", "NOTE:caf=E9", id="qp-wrong-bytes"),
    pytest.param(
        "NOTE;ENCODING=quoted-printable:caf=C3=A9", "NOTE:café", id="qp-lower-case"
    ),
    pytest.param("X-TEST;ENCODING=QUOTED-PRINTABLE:a=00b", "X-TEST:a=00b", id="qp-xml-control"),
    pytest.param(
        "N;ENCODING=QUOTED-PRINTABLE:Ex=3Bample;Ren=C3=A9;;;",
        "N:Ex\\;ample;René;;;",
        id="qp-separator-n",
    ),
    pytest.param(
        "ADR;ENCODING=QUOTED-PRINTABLE:;;Rue=3B 1;Town;;;",
        "ADR:;;Rue\\; 1;Town;;;",
        id="qp-separator-adr",
    ),
    pytest.param(
        "ORG;ENCODING=QUOTED-PRINTABLE:A=3BB;Unit", "ORG:A\\;B;Unit", id="qp-separator-org"
    ),
]


@pytest.mark.parametrize("line", VERBATIM)
def test_line_is_served_as_stored(tmp_path, monkeypatch, line):
    app, item = _book(tmp_path, monkeypatch, line)
    observed = _observe_read(app, item, _name(line))
    assert observed == _intact(line), f"observed {observed!r}"


@pytest.mark.parametrize("line, wire", CONVERTED)
def test_line_is_served_in_readable_form(tmp_path, monkeypatch, line, wire):
    app, item = _book(tmp_path, monkeypatch, line)
    observed = _observe_read(app, item, _name(line))
    assert observed == _intact(wire), f"observed {observed!r}"


def test_unescaped_comma_in_organization_is_served(tmp_path, monkeypatch):
    app, item = _book(tmp_path, monkeypatch, "ORG:Smith, Jones")
    observed = _observe_read(app, item, "ORG")
    assert observed in (_intact("ORG:Smith, Jones"), _intact("ORG:Smith\\, Jones")), (
        f"observed {observed!r}"
    )


@pytest.mark.parametrize("line", VERBATIM)
def test_unrelated_client_edit_keeps_the_line(tmp_path, monkeypatch, line):
    app, item = _book(tmp_path, monkeypatch, line)
    get_status, served = _call(app, "GET", CARD)
    assert get_status.startswith("200"), f"GET {get_status}"
    edited = served.replace("END:VCARD", "ROLE:Edited\r\nEND:VCARD")

    put_status, _body = _call(app, "PUT", CARD, edited.encode())

    stored = item.content.decode()
    observed = {
        "put": put_status[:1],
        "edit": _lines(stored, "ROLE"),
        "line": _lines(stored, _name(line)),
    }
    assert observed == {"put": "2", "edit": ["ROLE:Edited"], "line": [line]}, (
        f"observed {observed!r}"
    )
