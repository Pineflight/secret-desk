/**
 * Defense in depth: the portal never sends a secret value to an agent. If a response of an
 * agent-actions route still carries a field that looks like one, the client refuses to hand it on.
 * Only the text field `approveWith` (an instruction for the user, no proof) is exempt.
 */
const FORBIDDEN_LAST_WORDS = new Set(["value", "values", "secret", "secrets", "token", "tokens", "code", "codes", "hash", "hashes", "password", "passwords"]);
const ALLOWED_KEYS = new Set(["approvewith"]);

/** Splits camelCase, snake_case and kebab-case names into lower-case words. */
function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** true when the field name ends in value, secret, token, code, hash or password (`secretId` and `approvalId` do not). */
export function isForbiddenFieldName(key: string): boolean {
  if (ALLOWED_KEYS.has(key.toLowerCase())) return false;
  const last = words(key).at(-1);
  return last !== undefined && FORBIDDEN_LAST_WORDS.has(last);
}

/** Path of the first forbidden field in `data` (for example `items[0].secretValue`), or null. Never returns the content. */
export function findForbiddenField(data: unknown, path = ""): string | null {
  if (Array.isArray(data)) {
    for (const [index, item] of data.entries()) {
      const hit = findForbiddenField(item, `${path}[${index}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (data && typeof data === "object") {
    for (const [key, item] of Object.entries(data)) {
      const here = path ? `${path}.${key}` : key;
      if (isForbiddenFieldName(key)) return here;
      const hit = findForbiddenField(item, here);
      if (hit) return hit;
    }
  }
  return null;
}

/** Routes of agent actions v2: their answers are checked. Older routes answer variable values and the like by design. */
const CHECKED_ROUTES = [
  /^\/(policy|audit|approvals|runs|sync|team)(\/|\?|$)/,
  /^\/reviews\/[^/]+\/(confirm|reject|write-targets)$/,
  /^\/secrets\/[^/]+\/(renew|revoke)$/,
  /^\/variables\/[^/]+\/apply$/,
  /^\/evidence\/[^/]+\/[^/]+$/,
];

export const isCheckedRoute = (path: string): boolean => CHECKED_ROUTES.some((re) => re.test(path));
