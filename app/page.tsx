import ObservatoryConsole from "../components/observatory/console";
import { requireChatGPTUser } from "./chatgpt-auth";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export default async function Home() {
  await requireChatGPTUser("/");
  return <ObservatoryConsole />;
}
