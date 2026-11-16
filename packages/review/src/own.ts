// Recognising the store's own repository among the `git` sources of its facts.

/** `host/owner/name`, lowercase, from an https, ssh or scp-style remote; undefined otherwise. */
export function repoId(url: string): string | undefined {
  const text = url.trim();
  const match =
    /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/\s]+@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/.exec(
      text,
    );
  const host = match?.[1];
  const path = match?.[2];
  return host && path ? `${host}/${path}`.toLowerCase() : undefined;
}

/** A matcher for sources that point at `remote`. */
export function ownRepoMatcher(remote: string): (repo: string) => boolean {
  const own = repoId(remote);
  return (repo) => own !== undefined && repoId(repo) === own;
}
