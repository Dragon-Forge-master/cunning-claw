// A leaf: the shape of a picture on an approval card, apart from the
// approvals registry, so agent.ts and tools.ts can name it without importing
// approvals.ts (learn.test.ts holds them to that: no tool reaches a Learn controller).

/**
 * A picture the operator must see to answer the card: one that is about to
 * be published (an X post's image). base64 of the file's own bytes, checked
 * by the caller to be one of the four image types.
 *
 * A card that carries one is answered on the HUD and nowhere else. A phone
 * line shows text, a spoken answer is given without looking, and approving a
 * picture nobody saw is how a private screenshot gets posted on someone's
 * behalf. So: no phone card, no Pocket, no spoken code or passphrase; ntfy
 * says where to look. Denying still works from anywhere, as it always does.
 */
export interface CardPicture {
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** base64 of the bytes. Named `data` so redactDeep leaves it whole (redact.ts BINARY_FIELDS). */
  data: string;
  /** What to call it on the card: the file's name, never a full path. */
  name: string;
}

/**
 * Which of the four picture types these bytes are, by their signature, or null.
 * The name of a file says nothing: a "photo.png" can be a PDF or a key file.
 */
export function pictureMime(bytes: Buffer): CardPicture["mime"] | null {
  const head = (n: number, at = 0) => bytes.subarray(at, at + n);
  if (head(8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head(3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (head(6).toString("latin1") === "GIF87a" || head(6).toString("latin1") === "GIF89a") return "image/gif";
  if (head(4).toString("latin1") === "RIFF" && head(4, 8).toString("latin1") === "WEBP") return "image/webp";
  return null;
}
