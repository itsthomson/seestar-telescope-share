import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { loadDeepSkyCatalog } from "../lib/observatory/catalog-data.ts";

test("installed catalog shards preserve all source rows and fail closed on tampering or paths",()=>{
  assert.equal(loadDeepSkyCatalog().length,9743);
  const dir=mkdtempSync(join(tmpdir(),"catalog-shards-"));
  try{
    mkdirSync(join(dir,"catalog"));
    const row={id:"ngc1234",catalog:"NGC 1234",name:"Example catalog object",type:"Galaxy",sourceType:"G",raHours:4,decDegrees:20,aliases:[]};
    const bytes=Buffer.from("[\n"+JSON.stringify(row)+"\n]\n");writeFileSync(join(dir,"catalog/targets-000.json"),bytes);
    const part={file:"catalog/targets-000.json",sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length,count:1};
    const index={format:"openngc-shards-v1",count:1,parts:[part],uncompressedSha256:createHash("sha256").update(bytes).digest("hex")};
    const save=(value:unknown)=>writeFileSync(join(dir,"openngc-index.json"),JSON.stringify(value));
    save(index);assert.equal(loadDeepSkyCatalog(dir)[0].id,row.id);
    save({...index,parts:[{...part,file:"../other.json"}]});assert.throws(()=>loadDeepSkyCatalog(dir),/part is invalid/);
    save({...index,count:2});assert.throws(()=>loadDeepSkyCatalog(dir),/total is invalid/);
    save({...index,parts:[part,part]});assert.throws(()=>loadDeepSkyCatalog(dir),/part is invalid/);
    save(index);writeFileSync(join(dir,"catalog/targets-000.json"),Buffer.from(JSON.stringify([{...row,raHours:5}])));assert.throws(()=>loadDeepSkyCatalog(dir),/checksum is invalid/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
