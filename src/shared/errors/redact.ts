/** The courier webhook carries its secret in the path; it must never reach the logs. */
export function redactPath(path: string) {
  return path.replace(/(\/integrations\/ncm\/webhook\/)[^/?#]+/i, '$1[redacted]');
}
