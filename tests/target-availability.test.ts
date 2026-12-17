import test from "node:test";
import assert from "node:assert/strict";
import { targetAvailability } from "../components/observatory/target-availability.ts";
import { targetFor } from "../lib/observatory/domain.ts";

const now=Date.parse("2026-11-29T03:00:00Z"); // 9 PM at Starfront.
const target={...targetFor("m45")!,observableTonight:true,observingWindows:[{startsAt:"2026-11-29T04:00:00.000Z",endsAt:"2026-11-29T08:00:00.000Z"}]};

test("objects rising later tonight cannot be selected until their Starfront observing window opens",()=>{
  const later=targetAvailability({...target,visible:false},now);
  assert.equal(later.selectable,false);
  assert.equal(later.availableNow,false);
  assert.equal(later.label,"Available later (visible in 60 minutes)");
  assert.equal(later.times,"10:00 PM – Nov 29, 2:00 AM CT");
  const available=targetAvailability(target,Date.parse(target.observingWindows[0].startsAt));
  assert.equal(available.selectable,true);assert.equal(available.availableNow,true);assert.equal(available.label,"Available now");
});
test("future windows show a relative minute countdown with correct rounding and singular wording",()=>{
  const opens=Date.parse(target.observingWindows[0].startsAt);
  assert.equal(targetAvailability(target,opens-231*60_000).label,"Available later (visible in 231 minutes)");
  assert.equal(targetAvailability(target,opens-230*60_000).label,"Available later (visible in 230 minutes)");
  assert.equal(targetAvailability(target,opens-60_001).label,"Available later (visible in 2 minutes)");
  assert.equal(targetAvailability(target,opens-60_000).label,"Available later (visible in 1 minute)");
  assert.equal(targetAvailability(target,opens-1).selectable,false);
  assert.equal(targetAvailability(target,opens-1).label,"Available later (visible in 1 minute)");
  assert.equal(targetAvailability(target,opens).selectable,true);
  assert.equal(targetAvailability(target,opens).label,"Available now");
});
test("full-catalog objects without a window tonight cannot be selected even if above the horizon",()=>{
  const unavailable=targetAvailability({...target,visible:true,observableTonight:false,observingWindows:[]},now);
  assert.equal(unavailable.selectable,false);assert.equal(unavailable.availableNow,false);
  assert.equal(unavailable.label,"Not visible tonight");assert.equal(unavailable.times,"No observing window tonight");
});
test("expired and nearly ended windows stop being selectable before the catalog refresh",()=>{
  const end=Date.parse(target.observingWindows[0].endsAt);
  assert.equal(targetAvailability(target,end-300_000).selectable,true);
  assert.equal(targetAvailability(target,end-299_999).selectable,false);
  assert.equal(targetAvailability(target,end).selectable,false);
});
test("missing or unverified planning metadata cannot enable target selection",()=>{
  assert.equal(targetAvailability(targetFor("m45")!,now).selectable,false);
  assert.equal(targetAvailability({...target,observableTonight:undefined},now).selectable,false);
  assert.equal(targetAvailability({...target,observingWindows:[]},now).selectable,false);
});
test("daytime planning shows the next window in Central time through daylight saving changes",()=>{
  const summer={...target,observingWindows:[{startsAt:"2026-07-02T02:30:00Z",endsAt:"2026-07-02T09:00:00Z"}]};
  assert.equal(targetAvailability(summer,Date.parse("2026-07-01T18:00:00Z")).times,"9:30 PM – Jul 2, 4:00 AM CT");
});
