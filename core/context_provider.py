"""Select a single exact-session immutable context source, with bounded VW IO."""
from __future__ import annotations
import asyncio, hashlib, json, math, time
from copy import deepcopy
from typing import Any

class ContextProvider:
    def __init__(self, local: Any, vm_getter: Any):
        self.local=local; self.vm_getter=vm_getter; self.last_status={}

    async def get(self, session_id: str, *, exclude_event_ids=(), max_messages=20, max_chars=8000, enabled=True, timeout=0.5):
        target=str(session_id); excluded=list(exclude_event_ids)
        messages=self.local.messages(target, exclude_event_ids=excluded, max_messages=max_messages, max_chars=max_chars)
        snapshot={"api_version":1,"status":"ok","session_id":target,"messages":messages,"summary":None,"truncated":False,"coverage":{"incoming":"partial" if messages else "none","bot_sent":"partial" if any(x.get('is_bot') for x in messages) else "none","continuation_ready":any(x.get('is_bot') for x in messages),"capture_paths":["local"],"missing_paths":["uncooperative_send","streaming"]}}
        all_local = self.local.messages(target, exclude_event_ids=excluded, max_messages=80, max_chars=1000000)
        snapshot["truncated"] = len(messages) < len(all_local)
        snapshot["omitted"] = max(0, len(all_local)-len(messages))
        source="local"; reason="disabled" if not enabled else "not_installed"
        if enabled:
            try: vm=self.vm_getter()
            except Exception: vm=None; reason="unavailable"
            getter=getattr(vm,"get_routing_context",None)
            if callable(getter):
                try:
                    candidate=await asyncio.wait_for(getter(target,exclude_event_ids=excluded,max_messages=max_messages,max_chars=max_chars),timeout=max(0.05,float(timeout)))
                    self.validate(candidate,target,excluded,max_messages,max_chars)
                    if not candidate.get("coverage",{}).get("continuation_ready",False) and snapshot["coverage"]["continuation_ready"]:
                        reason="vw_incomplete"
                    else:
                        snapshot=deepcopy({k: candidate.get(k) for k in ("api_version", "status", "session_id", "instance_generation", "messages", "summary", "truncated", "coverage", "omitted")})
                        source="vw"; reason=""
                except asyncio.CancelledError: raise
                except asyncio.TimeoutError: reason="timeout"
                except ValueError as exc:
                    allowed = {"invalid_snapshot", "incompatible_version", "unavailable", "not_managed", "disabled", "wrong_session", "invalid_messages", "invalid_origin_or_identity", "invalid_text", "invalid_role", "unconfirmed_bot", "invalid_metadata", "over_budget", "invalid_coverage", "invalid_summary", "unsupported_summary", "invalid_generation", "invalid_time", "duplicate_identity", "private_media"}
                    reason = str(exc) if str(exc) in allowed else "invalid_snapshot"
                except Exception: reason="unavailable"
            elif vm is not None: reason="missing_api"
        snapshot["source"]=source; snapshot["fallback_reason"]=reason
        snapshot["snapshot_version"]=hashlib.sha256(json.dumps(snapshot,ensure_ascii=False,sort_keys=True,default=str).encode()).hexdigest()[:24]
        self.last_status={k:deepcopy(snapshot.get(k)) for k in ("source","fallback_reason","api_version","coverage","truncated","snapshot_version")}; self.last_status["message_count"]=len(snapshot["messages"])
        return snapshot

    @staticmethod
    def validate(snapshot, target, excluded, max_messages, max_chars):
        if not isinstance(snapshot,dict): raise ValueError("invalid_snapshot")
        if snapshot.get("api_version")!=1: raise ValueError("incompatible_version")
        if snapshot.get("status")!="ok": raise ValueError(str(snapshot.get("status") or "unavailable"))
        if snapshot.get("session_id")!=target: raise ValueError("wrong_session")
        rows=snapshot.get("messages")
        if not isinstance(rows,list) or len(rows)>max(0,int(max_messages)): raise ValueError("invalid_messages")
        if not isinstance(snapshot.get("instance_generation"), str) or not snapshot["instance_generation"] or len(snapshot["instance_generation"])>200: raise ValueError("invalid_generation")
        total=0; seen=set(); previous_order=None
        for x in rows:
            if isinstance(x, dict):
                identity=x.get("event_id")
                if identity in seen: raise ValueError("duplicate_identity")
                seen.add(identity)
                stamp=x.get("occurred_at", 0)
                if isinstance(stamp, bool) or not isinstance(stamp, (float, int)) or not math.isfinite(stamp) or stamp < 0 or stamp > time.time()+300: raise ValueError("invalid_time")
                if type(x.get("sequence", 0)) is not int or x.get("sequence", 0) < 0: raise ValueError("invalid_time")
            if not isinstance(x,dict) or x.get("origin_session_id")!=target or not x.get("event_id") or x.get("event_id") in excluded: raise ValueError("invalid_origin_or_identity")
            if not isinstance(x.get("event_id"),str): raise ValueError("invalid_origin_or_identity")
            order=(x.get("occurred_at",0), x.get("sequence",0), x["event_id"])
            if previous_order is not None and order < previous_order: raise ValueError("invalid_time")
            previous_order=order
            if not isinstance(x.get("text"),str): raise ValueError("invalid_text")
            if type(x.get("is_bot", False)) is not bool: raise ValueError("invalid_role")
            if x.get("is_bot") and (x.get("delivery") not in {"accepted","delivered"} or x.get("capture_source") != "cooperative_send"): raise ValueError("unconfirmed_bot")
            if not isinstance(x.get("reply_to", {}), dict) or not isinstance(x.get("media", []), list): raise ValueError("invalid_metadata")
            reply=x.get("reply_to", {})
            if set(reply)-{"event_id","message_id","sender_id"} or any(not isinstance(v,str) or len(v)>200 for v in reply.values()): raise ValueError("invalid_metadata")
            if len(x.get("media", []))>4: raise ValueError("invalid_metadata")
            for media in x.get("media", []):
                if not isinstance(media, dict) or set(media) - {"kind", "description"}: raise ValueError("invalid_metadata")
                if not isinstance(media.get("kind", ""),str) or not isinstance(media.get("description", ""),str) or len(media.get("kind", ""))>24 or len(media.get("description", ""))>300: raise ValueError("invalid_metadata")
                description = media.get("description", "")
                if any(token in description.lower() for token in ("file://", "c:\\", "c:/", "/c/users/", "/users/", "/home/", "/tmp/", "token=", "api_key=", "https://", "http://")): raise ValueError("private_media")
            total+=len(json.dumps(x, ensure_ascii=False, sort_keys=True))
        if total>max(0,int(max_chars)): raise ValueError("over_budget")
        if not isinstance(snapshot.get("coverage"),dict) or type(snapshot["coverage"].get("continuation_ready", False)) is not bool: raise ValueError("invalid_coverage")
        coverage = snapshot["coverage"]
        if len(json.dumps(coverage, ensure_ascii=False)) > 1200 or set(coverage)-{"incoming", "bot_sent", "capture_paths", "missing_paths", "continuation_ready"}: raise ValueError("invalid_coverage")
        for key in ("capture_paths", "missing_paths"):
            values=coverage.get(key, [])
            if not isinstance(values,list) or len(values)>12 or any(not isinstance(v,str) or len(v)>80 for v in values): raise ValueError("invalid_coverage")
        summary = snapshot.get("summary")
        if summary is not None and not isinstance(summary, (str, dict)): raise ValueError("invalid_summary")
        # v1 router has no trusted summary provenance adapter; reject nonempty
        # summaries rather than importing stale/cross-session claims into history.
        if summary: raise ValueError("unsupported_summary")
