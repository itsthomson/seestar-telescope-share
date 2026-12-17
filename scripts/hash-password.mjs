import { emitKeypressEvents } from "node:readline";
import { hashPassword } from "../lib/auth/password.ts";

if (process.argv.length > 2) {
  process.stderr.write("Provide the password through hidden input or stdin, never as a command argument.\n");
  process.exit(1);
}
async function passwordInput() {
  if (!process.stdin.isTTY) {
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk.toString();
      if (input.length > 514) throw new Error("Password is too long.");
    }
    return input.replace(/\r?\n$/, "");
  }
  process.stderr.write("Owner password (hidden, at least 12 characters): ");
  emitKeypressEvents(process.stdin);
  const wasRaw = process.stdin.isRaw;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve, reject) => {
    let input = "";
    const cleanup = () => { process.stdin.off("keypress", onKey); process.stdin.setRawMode(wasRaw); process.stdin.pause(); process.stderr.write("\n"); };
    const onKey = (text, key) => {
      if (key?.ctrl && key.name === "c") { cleanup(); reject(new Error("Cancelled.")); }
      else if (key?.name === "return" || key?.name === "enter") { cleanup(); resolve(input); }
      else if (key?.name === "backspace") input = input.slice(0, -1);
      else if (text && !key?.ctrl && !key?.meta && input.length < 512) input += text;
    };
    process.stdin.on("keypress", onKey);
  });
}
try {
  const password = await passwordInput();
  process.stdout.write(`${await hashPassword(password)}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Could not hash password."}\n`);
  process.exitCode = 1;
}
