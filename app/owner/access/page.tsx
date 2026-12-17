import { redirect } from "next/navigation";
import { Sparkles } from "lucide-react";
import { getChatGPTUser,getPortalRecoveryUser } from "../../chatgpt-auth";
import PortalSharing from "../../../components/observatory/portal-sharing";
import styles from "../../login/auth.module.css";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const metadata = {title:"Owner passwords — Seestar Share",referrer:"no-referrer" as const};
export default async function OwnerAccess() {
  if (!await getPortalRecoveryUser()) redirect("/owner/login");
  const owner=await getChatGPTUser();
  return <main className={styles.page}>
    <div className={styles.stars} aria-hidden="true"/>
    <a className={styles.brand} href="/"><Sparkles size={26} strokeWidth={1.2}/><span>seestar <span className={styles.slash}>/</span> share</span></a>
    <section className={`${styles.card} ${styles.wideCard}`}>
      <PortalSharing includeOwnerPassword needsOwnerSignIn={!owner?.isOwner} embedded/>
    </section>
    <p className={styles.footer}>One telescope. A shared experience.</p>
  </main>;
}
