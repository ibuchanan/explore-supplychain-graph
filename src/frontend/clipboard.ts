/**
 * Write to the clipboard and confirm the write took effect.
 *
 * Resolves `true` when the value was read back, `false` when the write
 * succeeded but reading it back is not permitted (so it is unverified), and
 * rejects when the write failed or the clipboard holds something else.
 */
export async function writeVerified(value: string): Promise<boolean> {
  await navigator.clipboard.writeText(value);
  let current: string;
  try {
    current = await navigator.clipboard.readText();
  } catch {
    return false;
  }
  if (current !== value) throw new Error("Clipboard write did not take effect");
  return true;
}
