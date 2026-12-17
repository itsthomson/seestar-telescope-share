import { redirect } from "next/navigation";
import { getChatGPTUser,getPortalRecoveryUser } from "../chatgpt-auth";
import { portalConfig } from "../../lib/auth/config.ts";
import AuthForm from "./auth-form";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = { title: "Open observatory — Seestar Share",referrer:"no-referrer" as const };
export default async function Login() {
  if (await getChatGPTUser()) redirect("/");
  if (await getPortalRecoveryUser()) redirect("/owner/access");
  return <AuthForm mode="shared" configured={Boolean(portalConfig())}/>;
}
