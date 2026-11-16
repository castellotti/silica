// Entry point of the `silica` command.

import { main } from "./main.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const code = await main(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  cwd: process.cwd(),
  stdin: readStdin,
});
process.exitCode = code;
// A hook must be gone as soon as it has answered, even if a slow lookup is still running.
if (process.argv[2] === "hook") process.stdout.write("", () => process.exit(code));
