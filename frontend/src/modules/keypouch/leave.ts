// React controls the native window and routing. The active Key editor owns its save.
type Guard = () => Promise<boolean>;
let guard: Guard | null = null;

export function setKeyLeaveGuard(next: Guard | null) {
  guard = next;
}

export function hasKeyEditor() {
  return guard !== null;
}

export async function preserveKeyEditor() {
  if (!guard) return true;
  try {
    return await guard();
  } catch {
    return false;
  }
}
