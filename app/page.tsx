import ObservatoryConsole from "../components/observatory/console";
import { requireChatGPTUser } from "./chatgpt-auth";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export default async function Home({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  await requireChatGPTUser("/");
  const { tab } = await searchParams;
  return <ObservatoryConsole initialTab={tab === "explore" ? tab : "observe"} />;
}
