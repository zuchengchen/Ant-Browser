export type Navigate = (path: string) => void;
let navigate: Navigate | undefined;

export function setNavigation(handler?: Navigate) {
  navigate = handler;
}

export function openSyncCenter(query?: { record: number } | { draft: string }) {
  let suffix = "";
  if (query) suffix = "record" in query ? "?record=" + query.record : "?draft=" + encodeURIComponent(query.draft);
  navigate?.("/key/sync" + suffix);
}
