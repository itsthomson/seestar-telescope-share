// Render the standalone simulator on hosted runners that provide ChromeDriver.
// Reuse the synthetic signed-in session from smoke-railway. No browser dependencies in production.
import {spawn,spawnSync} from "node:child_process";
import {createServer} from "node:net";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";

export async function smokeExplore(address,sessionCookie){
  assert.match(address,/^http:\/\/127\.0\.0\.1:\d+$/);
  if(spawnSync("chromedriver",["--version"]).status!==0){
    console.log("Browser smoke skipped (ChromeDriver unavailable)");
    return;
  }
  const probe=createServer().listen(0,"127.0.0.1");
  await once(probe,"listening");
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const driver=spawn("chromedriver",["--port="+port],{stdio:"ignore"});
  let session="";
  async function call(path,body,method="POST"){
    const res=await fetch("http://127.0.0.1:"+port+session+path,{
      method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(25000)
    });
    const {value}=await res.json();
    if(!res.ok)throw Error("Browser check failed on "+path+" ("+value?.error+")");
    return value;
  }
  const evaluate=(script,...args)=>call("/execute/sync",{script,args});
  async function until(script,label,...args){
    for(let i=0;i<80;i++){
      if(await evaluate(script,...args))return;
      await delay(150);
    }
    throw Error("Browser check timed out waiting for "+label);
  }
  const click=label=>until(`const b=[...document.querySelectorAll("button")].find(el=>el.offsetWidth&&el.textContent.trim()===arguments[0]);
    if(!b||b.disabled)return false;b.click();return true`,label,label);
  try{
    for(let i=0;i<50;i++){
      try{await call("/status",undefined,"GET");break}catch{await delay(100)}
    }
    const data=await call("/session",{capabilities:{alwaysMatch:{browserName:"chrome","goog:chromeOptions":{args:["--headless=new","--disable-dev-shm-usage","--window-size=1280,960"]}}}});
    session="/session/"+data.sessionId;
    await call("/url",{url:address+"/login"});
    const token=sessionCookie.split(";").map(v=>v.trim()).find(v=>v.startsWith("__Host-seestar_session="));
    assert.ok(token);
    await call("/cookie",{cookie:{name:"__Host-seestar_session",value:token.slice(token.indexOf("=")+1),path:"/",secure:true,httpOnly:true}});
    await call("/url",{url:address+"/?tab=explore"});
    await until('return !!document.querySelector("canvas[aria-label^=Sky]")',"sky map");
    await click("Finder");
    await until('return document.body.innerText.includes("diagonal frame")',"field view");
    await click("Collections");
    await until('return !!document.querySelector("progress")',"Messier progress");
    await click("Darkroom");
    await until('return !!document.querySelector("canvas[aria-label^=Simulated]") && document.body.innerText.includes("working image")',"simulated image");
    await click("Show unedited");
    await click("Show edit");
    await call("/window/rect",{width:420,height:860});
    await click("Sky map");
    await until('return !!document.querySelector("canvas[aria-label^=Sky]") && document.documentElement.scrollWidth<=window.innerWidth+1',"mobile map without overflow");
    assert.equal(await evaluate('return !!document.querySelector("nextjs-portal [data-nextjs-dialog], [role=alert]:not(:empty)")'),false);
    console.log("Explore Chrome simulator checks passed at desktop and mobile widths");
  }finally{
    if(session)await call("",undefined,"DELETE").catch(()=>{});
    driver.kill();
  }
}
