/** Which files of a commit may hold keys or passwords. Looks at the name only, and source code never counts. */
import path from "node:path";
import { isProtectedName } from "../../security/allowlist.js";

const SECRET_FILES: readonly RegExp[] = [
  /(?:creden[ct]ial|password|passwd|contrase[ñn]a)[^/]*\.(?:txt|csv|xlsx?)$/i,
  /(?:creden[ct]ial|client_?secret|service[-_]?account|firebase-adminsdk)[^/]*\.json$/i,
  /^token[^/]*\.json$/i,
  /\.(?:pem|key|p8|pfx|p12|ppk|jks|keystore|kdbx)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)$/i,
];
const DOUBTFUL_NAME = /creden[ct]ial|password|passwd|contrase[ñn]a|secret|token|(?<!\p{L})claves?(?!\p{L})|api[-_ ]?keys?|\.env(?:rc)?$|\.pgpass$/iu;
const SOURCE_OR_IMAGE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|java|kts?|cs|go|rs|rb|php|c|cc|cpp|h|hpp|swift|dart|lua|scala|sh|ps1|bat|html?|css|s[ac]ss|less|svg|png|jpe?g|webp|ico)$/i;

/** "secret": never goes into a commit. "doubtful": the user must hear its name before saying yes. */
export function secretRisk(file: string): "secret" | "doubtful" | undefined {
  const name = path.posix.basename(file).normalize("NFC");
  if (isProtectedName(name) || SECRET_FILES.some((pattern) => pattern.test(name))) return "secret";
  return DOUBTFUL_NAME.test(name) && !SOURCE_OR_IMAGE.test(name) ? "doubtful" : undefined;
}
