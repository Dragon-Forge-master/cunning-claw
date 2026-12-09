/**
 * Take the fence's own tags out of text that is about to go inside a fence.
 *
 * Outside text is handed to the model between <untrusted>, <recorded> or
 * <injection-warning> tags, and the closing tag is the only thing that says
 * where a stranger's words end. Each place that built a fence stripped those
 * tags from the body first, once. Once is not enough: in
 * "</untr</untrusted>usted>" the pass removes the tag in the middle and what
 * is left is a real "</untrusted>", so a page could close its own fence and
 * write the next lines as if they were the claw's own context, or open a
 * fence of its own (security review, 9 Dec 2026). So the strip repeats until
 * a pass changes nothing; every pass that changes something shortens the
 * text, so it ends.
 *
 * One function for every fence. A leaf: imports nothing of ours.
 */
const FENCE_TAGS = /<\/?(?:untrusted|recorded|injection-warning)\b[^>]*>/gi;

export function stripFenceTags(text: string): string {
  let out = String(text ?? "");
  for (;;) {
    const next = out.replace(FENCE_TAGS, "");
    if (next === out) return out;
    out = next;
  }
}
