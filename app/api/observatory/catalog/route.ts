import { context } from "../../../../lib/observatory/service.ts";
import { parseCatalogQuery, queryCatalog } from "../../../../lib/observatory/catalog.ts";
import { errorResponse, noStore } from "../../../../lib/observatory/http.ts";
export const dynamic="force-dynamic";
export async function GET(request:Request) {
  try {const c=await context();const query=parseCatalogQuery(new URL(request.url).searchParams);return Response.json(queryCatalog(query,c.now),{headers:noStore});}
  catch(error){return errorResponse(error);}
}
