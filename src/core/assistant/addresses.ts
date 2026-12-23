/** Addresses that the user gave or a search found. Any other may come from a page that wants data sent to it (§53). */

const ADDRESS = /(?:https?:\/\/)?(?:[^\s/@"'<>()]+@)?(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?::\d+)?(?:[/?#][^\s"'<>]*)?/giu;

/** Every address written in a text, ready to compare. */
export function addressesIn(text: string): string[] {
  return (text.match(ADDRESS) ?? []).flatMap((found) => comparable(found.replace(/[.,;:!?)\]]+$/, "")) ?? []);
}

/** The whole address, not only its site: what goes after the site may carry data. Null when it is not one. */
export function comparable(address: string): string | null {
  try {
    const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`);
    const login = url.username || url.password ? `${url.username}:${url.password}@` : "";
    return `${login}${url.host.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}${url.search}`;
  } catch {
    return null;
  }
}
