import assert from 'node:assert/strict';
import test from 'node:test';
import { participationHarness } from './participation-fixtures.mjs';
import { StoredParticipationReadModel } from '../src/adapters/mock/participation-read-model.ts';
import { checkParticipationSession } from '../src/server/local-pg/participation-runtime.ts';
import { ScopedSnapshotSession } from '../src/server/local-pg/scoped-session.ts';

test('review: optional projection never substitutes for any of the three required source records',()=>{
 const h=participationHarness();new StoredParticipationReadModel(h.store,h.scope).sync();
 for(const namespace of ['asset-genesis','clock','participation']){
  const session=new ScopedSnapshotSession(h.scope,h.store.checkpoints(h.scope).filter(row=>row.key.namespace!==namespace));
  try{assert.throws(()=>checkParticipationSession(session,h.scope),{code:'CHECKPOINT_INVALID'});}finally{session.close();}
 }
});
test('review: optional namespace only accepts the exact known projection record identity',()=>{
 const h=participationHarness();h.store.compareAndSwap({scope:h.scope,namespace:'participation-read-model',recordId:'unexpected'},null,{bad:true});
 const session=new ScopedSnapshotSession(h.scope,h.store.checkpoints(h.scope));
 try{assert.throws(()=>checkParticipationSession(session,h.scope),{code:'CHECKPOINT_INVALID'});}finally{session.close();}
});
