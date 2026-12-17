import test from "node:test";
import assert from "node:assert/strict";
import { parseObservatoryState } from "../components/observatory/api-contract.ts";
const state={mode:"live",user:{id:"viewer",name:"Observer",role:"viewer"},lease:null,leaseGeneration:0,queue:[],run:null,captures:[],audit:[],
  roof:{status:"unknown",updatedAt:"2026-11-29T02:22:25Z",source:"Starfront",ageSeconds:0},
  connection:{status:"disconnected",detail:"Waiting for telescope connection.",checkedAt:"2026-11-29T02:22:25Z"},targets:[],members:[],
  stats:{captures:0,sessions:0,integrationMinutes:0},liveControlEnabled:false,serverTime:"2026-11-29T02:22:25Z"};
test("the browser preserves bounded lifecycle phases and rejects unsupported phases",()=>{
  assert.equal(parseObservatoryState(state).connection.phase,undefined);
  for(const phase of ["connecting","releasing","released","failed"] as const){
    const parsed=parseObservatoryState({...state,connection:{...state.connection,phase}});
    assert.equal(parsed.connection.phase,phase);assert.equal(parsed.connection.status,"disconnected");
    assert.equal(parsed.liveControlEnabled,false);
  }
  assert.throws(()=>parseObservatoryState({...state,connection:{...state.connection,phase:"pretend_connected"}}),/invalid status/);
});
