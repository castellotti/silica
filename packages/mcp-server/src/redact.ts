// Keeps local paths and credentials out of what is sent to a client.

import { oneLine as collapse } from "@castellotti/core";

/** One line of a system message, without absolute paths or credentials in a URL. */
export function oneLine(text: string, max = 200): string {
  const one = collapse(
    text
      .replace(/(?<=\/\/)[^/@\s]+@/g, "")
      .replace(/(?<![\w:/.@-])(?:[A-Za-z]:)?[\\/][^\s"'`;,)]*[\\/][^\s"'`;,)]*/g, "<path>"),
  );
  return one.length > max ? `${one.slice(0, max)}…` : one;
}
