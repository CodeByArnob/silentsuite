"""Changes a shared collection refuses because the member may no longer write.

They would wait for upload forever, so the dashboard can download them as one
file and then replace them with the server's versions.
"""

import time
import uuid
from base64 import b64encode

from . import local_cache
from .birthdays import _escape_text, _fold


def pending(username):
    """Refused changes per collection of one account. Local only: no network."""
    # Most accounts have none; do not open a session only to learn that.
    if not local_cache.has_pending_items(username):
        return []
    from .radicale import etesync_cache

    with etesync_cache.etesync_for_user(username, exclusive=False) as (service, _created):
        return service.refused_edits()


def download(username, collection, state):
    """(suffix, file) with the changes shown as ``state``, or None when they changed."""
    from .radicale import etesync_cache

    with etesync_cache.etesync_for_user(username, exclusive=False) as (service, _created):
        result = service.read_refused_edits(collection, state)
    if result is None:
        return None
    suffix, entries = result
    return suffix, build_file(suffix, entries)


def discard(username, collection, state):
    """Drop the changes shown as ``state``; False when they or the access changed."""
    from .radicale import etesync_cache

    # The same per-account serialization the sync thread uses.
    with etesync_cache.etesync_for_user(username, exclusive=True, read_only=False) as (service, _created):
        return service.discard_refused_edits(collection, state)


def _read(content, kind):
    """(lines, components) of one stored card or calendar, or None if it is not one."""
    try:
        text = content.decode("utf-8")
    except (AttributeError, UnicodeDecodeError):
        return None
    lines = [line for line in text.replace("\r\n", "\n").split("\n") if line]
    stack, components = [], []
    for line in lines:
        name, _, value = line.partition(":")
        name, value = name.upper(), value.strip().upper()
        if not stack and (name, value) != ("BEGIN", kind):
            return None
        if name == "BEGIN":
            stack.append(value)
            if len(stack) == 2:
                components.append([])
        if len(stack) > 1:
            components[-1].append(line)
        if name == "END" and stack.pop() != value:
            return None
    if stack or not lines or (kind == "VCALENDAR" and not components):
        return None
    return lines, components


def build_file(suffix, entries):
    """One .ics or .vcf file with every ``(uid, deleted, content)`` change.

    Edited and new items keep their exact text. Deletions, and content that is
    not a readable item, are listed in one extra entry (a journal note or a
    contact) so that nothing is left out silently. Their UIDs are in X-
    properties only: importing the file must not touch the real items.
    """
    kind = "VCARD" if suffix == ".vcf" else "VCALENDAR"
    encoding = "ENCODING=b" if kind == "VCARD" else "ENCODING=BASE64;VALUE=BINARY"
    cards, zones, components, notes = [], {}, [], []
    deleted = unreadable = 0
    for uid, is_deleted, content in entries:
        parsed = None if is_deleted else _read(content, kind)
        if parsed is not None:
            lines, blocks = parsed
            if kind == "VCARD":
                cards += lines
                continue
            for block in blocks:
                if block[0].upper().startswith("BEGIN:VTIMEZONE"):
                    # Items repeat the zones they use; a file may define each once.
                    zones.setdefault(next((x for x in block if x.upper().startswith("TZID")), ""), block)
                else:
                    components += block
        elif is_deleted:
            deleted += 1
            notes.append("X-SILENTSUITE-DELETED:" + _escape_text(uid))
        else:
            unreadable += 1
            notes.append("X-SILENTSUITE-UNREADABLE:" + _escape_text(uid))
            if content:
                notes.append(f"X-SILENTSUITE-CONTENT;{encoding}:" + b64encode(content).decode("ascii"))
    title = "Refused changes: " + " and ".join(
        f"{count} {what}" for count, what in ((deleted, "deleted"), (unreadable, "unreadable")) if count
    )
    notes = [_fold(line) for line in notes]
    if kind == "VCARD":
        lines = cards
        if notes:
            lines += ["BEGIN:VCARD", "VERSION:3.0", "FN:" + title, f"N:{title};;;;", *notes, "END:VCARD"]
    else:
        lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SilentSuite//Bridge//EN"]
        lines += [line for zone in zones.values() for line in zone]
        lines += components
        if notes:
            lines += [
                "BEGIN:VJOURNAL", f"UID:{uuid.uuid4()}", time.strftime("DTSTAMP:%Y%m%dT%H%M%SZ", time.gmtime()),
                "SUMMARY:" + title, *notes, "END:VJOURNAL",
            ]
        lines.append("END:VCALENDAR")
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")
