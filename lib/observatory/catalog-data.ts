import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export type CatalogRecord = { id:string; name:string; catalog:string; type:string; sourceType:string; raHours:number; decDegrees:number; aliases:string[]; magnitude?:number; magnitudeBand?:string; majorAxisArcmin?:number; minorAxisArcmin?:number; constellation?:string };
type Part = {file:string;sha256:string;bytes:number;count:number};

/** Immutable bundled data only. No request can choose a path or source URL. */
export function loadDeepSkyCatalog(directory=join(process.cwd(),"data")):CatalogRecord[] {
  const indexBytes=readFileSync(join(directory,"openngc-index.json"));
  if(indexBytes.length>100_000)throw new Error("The installed sky catalog index is invalid.");
  const index=JSON.parse(indexBytes.toString("utf8"));
  if(index.format!=="openngc-shards-v1"||!Number.isSafeInteger(index.count)||index.count<1||index.count>30_000||!Array.isArray(index.parts)||index.parts.length<1||index.parts.length>256||typeof index.uncompressedSha256!=="string"||!/^[a-f0-9]{64}$/.test(index.uncompressedSha256))throw new Error("The installed sky catalog index is invalid.");
  const records:CatalogRecord[]=[],files=new Set<string>(),ids=new Set<string>();
  const canonical=createHash("sha256").update("[\n");
  for(const part of index.parts as Part[]){
    if(!part||typeof part.file!=="string"||!/^catalog\/targets-\d{3}\.json$/.test(part.file)||files.has(part.file)||!Number.isSafeInteger(part.bytes)||part.bytes<1||part.bytes>262_144||!Number.isSafeInteger(part.count)||part.count<1||part.count>1000||typeof part.sha256!=="string"||!/^[a-f0-9]{64}$/.test(part.sha256))throw new Error("The installed sky catalog part is invalid.");
    files.add(part.file);const bytes=readFileSync(join(directory,part.file));
    if(bytes.length!==part.bytes||createHash("sha256").update(bytes).digest("hex")!==part.sha256)throw new Error("The installed sky catalog checksum is invalid.");
    if(bytes.subarray(0,2).toString()!=="[\n"||bytes.subarray(-3).toString()!=="\n]\n")throw new Error("The installed sky catalog format is invalid.");
    if(records.length)canonical.update(",\n");canonical.update(bytes.subarray(2,bytes.length-3));
    const rows=JSON.parse(bytes.toString("utf8"));if(!Array.isArray(rows)||rows.length!==part.count)throw new Error("The installed sky catalog count is invalid.");
    for(const row of rows){
      if(!row||typeof row.id!=="string"||!/^[a-z][a-z0-9]{0,39}$/.test(row.id)||ids.has(row.id)||typeof row.name!=="string"||!row.name||typeof row.catalog!=="string"||typeof row.sourceType!=="string"||!["Galaxy","Nebula","Star cluster"].includes(row.type)||!Number.isFinite(row.raHours)||row.raHours<0||row.raHours>=24||!Number.isFinite(row.decDegrees)||row.decDegrees< -28.4525||row.decDegrees>90||!Array.isArray(row.aliases)||row.aliases.some((alias:unknown)=>typeof alias!=="string"))throw new Error("The installed sky catalog target is invalid.");
      ids.add(row.id);records.push(row);
    }
  }
  if(records.length!==index.count)throw new Error("The installed sky catalog total is invalid.");
  if(canonical.update("\n]\n").digest("hex")!==index.uncompressedSha256)throw new Error("The installed sky catalog source checksum is invalid.");
  return records;
}
