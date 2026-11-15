// Fact ids from headings: lowercase letters, digits and hyphens, unique within a concept.

const MAX_SLUG = 60;

/** `Run Locally` → `run-locally`; text with no letters or digits → `section`. */
export function slugOf(text: string): string {
  const slug = text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cut = slug.length > MAX_SLUG ? slug.slice(0, MAX_SLUG).replace(/-[^-]*$/, "") : slug;
  return cut === "" ? "section" : cut;
}

/** Hands out ids, adding `-2`, `-3`… to one already given. */
export class IdPool {
  readonly #used = new Set<string>();

  take(wanted: string): string {
    let id = wanted;
    for (let n = 2; this.#used.has(id); n++) id = `${wanted}-${n}`;
    this.#used.add(id);
    return id;
  }
}
