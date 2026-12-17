import type { ObservatoryState } from "../../lib/observatory/types.ts";

type Status = Pick<ObservatoryState,"mode"|"connection">;
/** Presentation follows confirmed lifecycle state; it never enables control. */
export function connectionDisplay(state:Status|null,stale:boolean,liveReady:boolean) {
  if(!state)return {title:"Checking observatory status",detail:"Confirming the operating mode and telescope connection…",pill:"CHECKING STATUS",tone:"waiting"};
  if(state.mode==="simulator")return {title:"Simulator mode",detail:"Explore the controls together. Telescope movement and imagery are simulated.",pill:"NO HARDWARE COMMANDS",tone:"simulation"};
  if(stale)return {title:"Connection interrupted",detail:"Commands are paused while status is refreshed.",pill:"STATUS UNAVAILABLE",tone:"unavailable"};
  const {connection}=state,detail=connection.detail;
  if(connection.reason==="starfront_network_required")return {title:"Connect Starfront’s private network",detail,pill:"CONFIGURATION REQUIRED",tone:"unavailable"};
  if(connection.phase==="connecting")return {title:"Connecting telescope",detail,pill:"CONNECTING",tone:"waiting"};
  if(connection.phase==="releasing")return {title:"Releasing telescope",detail,pill:"RELEASING",tone:"waiting"};
  if(connection.phase==="released")return {title:"Telescope connection available",detail,pill:"TAKE CONTROL",tone:"waiting"};
  if(connection.status!=="connected")return {title:"Telescope disconnected",detail,pill:"CONNECTION UNAVAILABLE",tone:"unavailable"};
  return {title:"Live telescope",detail,pill:liveReady?"CONTROL ENABLED":"CONTROL PAUSED",tone:"live"};
}
