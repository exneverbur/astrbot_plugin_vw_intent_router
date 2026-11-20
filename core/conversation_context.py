"""Bounded structured conversation context for intent routing."""
from __future__ import annotations
import hashlib, json, time, math
from dataclasses import dataclass, field, asdict
from typing import Any, Iterable
from copy import deepcopy

@dataclass
class ContextMessage:
    event_id: str
    origin_session_id: str
    text: str = ""
    message_id: str = ""
    sender_id: str = ""
    sender_name: str = ""
    is_bot: bool = False
    occurred_at: float = 0.0
    sequence: int = 0
    reply_to: dict[str, str] = field(default_factory=dict)
    media: list[dict[str, Any]] = field(default_factory=list)
    capture_source: str = "incoming"
    delivery: str = "received"
    send_operation_id: str = ""
    truncated: bool = False

    @property
    def confirmed(self) -> bool:
        return (not self.is_bot) or (self.capture_source == "cooperative_send" and self.delivery in {"accepted", "delivered"})

    def public(self) -> dict[str, Any]:
        data = asdict(self)
        data.pop("send_operation_id", None)
        return data

class ConversationContext:
    def __init__(self, *, max_messages: int = 80, max_age_seconds: float = 1800.0) -> None:
        self.max_messages = max(1, int(max_messages)); self.max_age_seconds = max(0.0, float(max_age_seconds))
        self._rows: dict[str, list[ContextMessage]] = {}; self._events: set[tuple[str, str]] = set(); self._ops: set[tuple[str, str]] = set()

    def record(self, message: ContextMessage | dict[str, Any]) -> bool:
        row = deepcopy(message) if isinstance(message, ContextMessage) else ContextMessage(**deepcopy(message))
        if not row.event_id or not row.origin_session_id or not row.confirmed: return False
        if type(row.is_bot) is not bool or isinstance(row.occurred_at, bool) or not isinstance(row.occurred_at, (int, float)) or not math.isfinite(row.occurred_at) or row.occurred_at > time.time()+300: return False
        row.truncated = row.truncated or len(str(row.text or "")) > 800
        row.text = str(row.text or "")[:800]
        row.sender_id = str(row.sender_id or "")[:200]; row.sender_name = str(row.sender_name or "")[:100]
        row.reply_to = {k: str(v)[:200] for k, v in row.reply_to.items() if k in {"event_id", "message_id", "sender_id"}}
        safe_media=[]
        for x in row.media[:4]:
            if not isinstance(x, dict): continue
            description=str(x.get("description", ""))
            if any(token in description.lower() for token in ("file://", "c:\\", "c:/", "/c/users/", "/users/", "/home/", "/tmp/", "token=", "api_key=", "http://", "https://")): description="[媒体描述不可安全展示]"
            row.truncated = row.truncated or len(description)>300
            safe_media.append({"kind":str(x.get("kind", ""))[:24], "description":description[:300]})
        row.media=safe_media
        identity = (row.origin_session_id, row.event_id)
        operation = (row.origin_session_id, row.send_operation_id)
        if identity in self._events or (row.send_operation_id and operation in self._ops): return False
        self._events.add(identity)
        if row.send_operation_id: self._ops.add(operation)
        rows = self._rows.setdefault(row.origin_session_id, []); rows.append(row)
        rows.sort(key=lambda x: (x.occurred_at, x.sequence, x.event_id))
        if self.max_age_seconds:
            cutoff = time.time() - self.max_age_seconds
            rows[:] = [x for x in rows if not x.occurred_at or x.occurred_at >= cutoff]
        del rows[:-self.max_messages]
        # Identity retention follows the bounded retained window, never unbounded
        # process lifetime. The routing event ledger handles processing idempotency.
        if len(self._events) > 8000:
            self._events = {(x.origin_session_id, x.event_id) for values in self._rows.values() for x in values}
            self._ops = {(x.origin_session_id, x.send_operation_id) for values in self._rows.values() for x in values if x.send_operation_id}
        if len(self._rows) > 200:
            oldest = min(self._rows, key=lambda key: max((x.occurred_at for x in self._rows[key]), default=0))
            self._rows.pop(oldest, None)
        return True

    def messages(self, session_id: str, *, exclude_event_ids: Iterable[str] = (), max_messages: int = 20, max_chars: int = 8000) -> list[dict[str, Any]]:
        excluded = {str(x) for x in exclude_event_ids}; cutoff = time.time()-self.max_age_seconds
        rows = [x for x in self._rows.get(str(session_id), []) if x.event_id not in excluded and x.confirmed and (not self.max_age_seconds or not x.occurred_at or x.occurred_at >= cutoff)]
        rows = rows[-max(0, int(max_messages)):] if int(max_messages) > 0 else []
        kept=[]; used=0
        for row in reversed(rows):
            cost = len(json.dumps(row.public(), ensure_ascii=False, sort_keys=True))
            if used + cost > max(0, int(max_chars)): break
            kept.append(row); used += cost
        return deepcopy([x.public() for x in reversed(kept)])

    def fingerprint(self, session_id: str, **kwargs: Any) -> str:
        raw = json.dumps(self.messages(session_id, **kwargs), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(raw.encode()).hexdigest()[:24]
