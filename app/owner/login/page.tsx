import { redirect } from "next/navigation";
import { getChatGPTUser,getPortalRecoveryUser } from "../../chatgpt-auth";
import { portalConfig } from "../../../lib/auth/config.ts";
import AuthForm from "../../login/auth-form";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title:"Owner access — Seestar Share",referrer:"no-referrer" as const };
export default async function OwnerLogin() {
  if ((await getChatGPTUser())?.isOwner) redirect("/");
  if (await getPortalRecoveryUser()) redirect("/owner/access");
  return <AuthForm mode="owner" configured={Boolean(portalConfig())}/>;
}
