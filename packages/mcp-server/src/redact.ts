// Keeps local paths and credentials out of what is sent to a client.

/** One line of a system message, without absolute paths or credentials in a URL. */
export function oneLine(text: string, max = 200): string {
  const one = text
    .replace(/(?<=\/\/)[^/@\s]+@/g, "")
    .replace(/(?<![\w:/.@-])(?:[A-Za-z]:)?[\\/][^\s"'`;,)]*[\\/][^\s"'`;,)]*/g, "<path>")
    .replace(/\s+/g, " ")
    .trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}
