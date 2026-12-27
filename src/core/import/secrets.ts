/** What must not be copied into a diagram, which is usually committed and shared. */

const SECRET_NAME = /(pass(word|wd|phrase)?|pwd|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|credential|auth|webhook|connection[-_]?string)/i;
const NOT_A_SECRET_NAME = /(Name|Arn|Id|Path|Ref|Url|Uri|NAME|ARN|ID|PATH|REF|URL|URI)$/;
/** Keys and tokens with a known form. */
const SECRET_FORM = [
  /(?:AKIA|ASIA)[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY/,
  /^(?:sk|rk|pk)[-_](?:live|test|ant|proj)[-_]|^sk-[A-Za-z0-9_-]{16,}|^whsec_/,
  /^(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}|^gl[a-z]{1,8}-[A-Za-z0-9_-]{16,}/,
  /^xox[abeprs]-|^xapp-|^SG\.[A-Za-z0-9_-]{10,}|^AIza[A-Za-z0-9_-]{20,}|^ya29\./,
  /^(?:npm|hf|pypi|shpat|shpss|dop_v1|dapi)[-_]?[A-Za-z0-9_-]{24,}/,
  /^eyJ[A-Za-z0-9_-]{8,}\.|^(?:Bearer|Basic) \S/,
  // A password in an address, with or without a user before it.
  /:\/\/[^/\s:@]*:[^/\s@]+@/,
  // A password in a connection string, or a token in the query of an address.
  /(?:^|[;&?\s])(?:code|auth|sig|pwd|pass|[\w-]*(?:key|token|secret|password|passwd|signature))\s*=\s*[^\s;&]/i,
  // Addresses that are a secret in themselves.
  /hooks\.slack\.com\/|discord(?:app)?\.com\/api\/webhooks\/|webhook\.office\.com\/|\/webhooks?\/[^/\s]+/i,
];

/** True when a value should not be copied into a diagram: its name or its form says it is a secret. */
export function looksSecret(name: string, value: unknown): boolean {
  if (SECRET_NAME.test(name) && !NOT_A_SECRET_NAME.test(name)) return true;
  if (typeof value !== 'string') return false;
  if (SECRET_FORM.some((re) => re.test(value))) return true;
  // A long run of letters and digits with nothing that reads as a name, a path or an address.
  return /^[A-Za-z0-9+/=_-]{32,}$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value) && (/^[0-9a-f]+$/i.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value)));
}
