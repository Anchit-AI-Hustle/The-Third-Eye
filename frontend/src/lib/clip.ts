// Cutting text for storage. A stored report that ends mid-word loses its last
// instruction and looks complete while doing it, so anything clipped says so.
export function clip(text: string, max: number): string {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const room = s.slice(0, max);
  const end = Math.max(room.lastIndexOf(". "), room.lastIndexOf("! "), room.lastIndexOf("? "), room.lastIndexOf("\n"));
  const cut = end > max * 0.5 ? room.slice(0, end + 1) : room.slice(0, Math.max(room.lastIndexOf(" "), 1));
  return `${cut.trimEnd()} [...truncated]`;
}
