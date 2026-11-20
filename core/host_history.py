"""Conservative bounded recovery from optional host conversation manager.

Legacy AstrBot role/content histories have neither event identities nor send
receipts; they are not evidence of confirmed group speech. Refuse those rows.
"""
from __future__ import annotations
import asyncio, json
from .conversation_context import ContextMessage

async def recover_host_history(context, store, session_id, *, timeout=0.25):
    manager=getattr(context,'conversation_manager',None) or getattr(context,'conversation_mgr',None)
    if manager is None: return {'status':'missing_manager','restored':0,'coverage':'none'}
    async def read():
        cid=await manager.get_curr_conversation_id(session_id)
        if not cid: return None
        return await manager.get_conversation(session_id,cid,create_if_not_exists=False)
    try:
        conv=await asyncio.wait_for(read(),timeout=max(.05,float(timeout)))
    except asyncio.CancelledError: raise
    except asyncio.TimeoutError: return {'status':'timeout','restored':0,'coverage':'none'}
    except Exception: return {'status':'unavailable','restored':0,'coverage':'none'}
    if conv is None: return {'status':'no_history','restored':0,'coverage':'none'}
    # Host get_conversation currently ignores origin when looking up cid. Require
    # an explicit canonical origin supplied by a compatible host adapter.
    if getattr(conv,'origin_session_id',None)!=session_id: return {'status':'unproven_session','restored':0,'coverage':'none'}
    raw=getattr(conv,'history',[])
    if isinstance(raw,str):
        if len(raw)>128000: return {'status':'history_too_large','restored':0,'coverage':'none'}
        try: raw=json.loads(raw)
        except (ValueError,TypeError): return {'status':'invalid_history','restored':0,'coverage':'none'}
    if not isinstance(raw,list): return {'status':'invalid_history','restored':0,'coverage':'none'}
    restored=0; rejected=0
    for row in raw[-80:]:
        if not isinstance(row,dict) or row.get('origin_session_id')!=session_id or not row.get('event_id') or not row.get('sender_id') or row.get('role') not in {'user','assistant'}:
            rejected+=1; continue
        bot=row['role']=='assistant'
        if bot and (row.get('delivery') not in {'accepted','delivered'} or not row.get('send_operation_id')):
            rejected+=1; continue
        restored+=bool(store.record(ContextMessage(event_id=str(row['event_id']),origin_session_id=session_id,text=str(row.get('text',row.get('content','')))[:800],sender_id=str(row['sender_id']),sender_name=str(row.get('sender_name','')),is_bot=bot,occurred_at=float(row.get('occurred_at',0)),capture_source='cooperative_send' if bot else 'host_history',delivery=row.get('delivery','received'),send_operation_id=str(row.get('send_operation_id','')))))
    return {'status':'partial' if restored else 'unproven_identity_or_receipt','restored':restored,'rejected':rejected,'coverage':'partial' if restored else 'none'}
