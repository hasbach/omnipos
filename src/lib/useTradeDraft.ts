import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './api';

export type Draft<T> = { lines:Record<string,T>; note:string };
type Snapshot<T> = { data:Draft<T>|null; version:string|null };
type Status = 'loading'|'ready'|'saving'|'saved'|'error'|'conflict';
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');

// One write at a time. Rapid keystrokes replace the queued snapshot, never the
// in-flight one. The queue finishes even when the user navigates away.
export function useTradeDraft<T>(enabled:boolean,id:string,order='',shipment='') {
  const [,render] = useState(0);
  const [generation,reload] = useState(0);
  const state = useMemo(()=>({
    scope:{id,order,shipment}, status:(enabled?'loading':'ready') as Status,
    current:{data:null,version:null} as Snapshot<T>, previous:null as string|null,
    pending:null as Snapshot<T>|null, writing:null as Promise<void>|null, loaded:!enabled
  }),[enabled,id,order,shipment,generation]);
  const refresh = useCallback(()=>render(n=>n+1),[]);
  useEffect(()=>{
    if (!enabled) return;
    let live = true;
    api.post<Snapshot<T>>('/api/commerce/draft',{...state.scope,cmd:'load'}).then(snapshot=>{
      if (!live) return;
      state.loaded=true;
      state.current=snapshot;
      state.previous=snapshot.version;
      state.status=snapshot.data?'saved':'ready';
      refresh();
    }).catch(()=>{ if (live) { state.status='error'; refresh(); } });
    return ()=>{live=false;};
  },[state,enabled,refresh]);

  async function flush() {
    if (!state.loaded || state.status==='conflict') return false;
    if (!enabled) return true;
    if (!state.writing && state.pending) {
      state.status='saving';
      refresh();
      state.writing=(async()=>{
        while (state.pending) {
          const next=state.pending;
          try {
            await api.post('/api/commerce/draft',{...state.scope,cmd:'save',previous:state.previous,...next});
            state.previous=next.version;
            if (state.current===next) state.pending=null;
            else state.pending=state.current;
          } catch (e:any) {
            state.status=e.code==='B2B_draft_conflict'?'conflict':'error';
            return;
          }
        }
        state.status=state.current.data?'saved':'ready';
      })().finally(()=>{state.writing=null;refresh();});
    }
    await state.writing;
    return !state.pending;
  }

  function update(data:Draft<T>|null) {
    if (!state.loaded || state.status==='conflict') return Promise.resolve(false);
    state.current={data,version:data ? nonce() : null};
    if (enabled && !state.pending) state.pending=state.current;
    refresh();
    return flush();
  }
  // The server removes the matching version after the business operation succeeds.
  function completed() {
    state.current={data:null,version:null};
    state.previous=null;
    state.status='ready';
    refresh();
  }
  return {data:state.current.data,version:state.current.version,status:state.status,
    ready:state.loaded && state.status!=='conflict',update,flush,completed,
    retry:()=>{ if (!state.loaded || state.status==='conflict') reload(n=>n+1); else void flush(); }};
}
