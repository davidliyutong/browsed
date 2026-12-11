const KEY = "browsed:reloaded-at";

export let reloading = false;

export const isChunkLoadError = (e: unknown) =>
  e instanceof Error &&
  /dynamically imported module|Importing a module script failed|module script/i.test(e.message);

export function reloadForNewVersion(): boolean {
  try {
    if (Date.now() - Number(sessionStorage.getItem(KEY) ?? 0) < 10_000) return false;
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    return false;
  }
  reloading = true;
  location.reload();
  return true;
}
