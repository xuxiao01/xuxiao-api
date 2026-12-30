// Source-controlled retirement. A saved model alone never enables sending conversations.
// Require fresh consent before restoring attribution in a future release.
export function isAttributionEnabled(): boolean {
  return false;
}
