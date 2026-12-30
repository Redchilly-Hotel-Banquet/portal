import { parseImageDataUrl, r2 } from "./r2";
import { makeWebpVariants, webpKey } from "./webp";

/**
 * Menu photos: the uploaded original stays in R2 under Menu/, and screens render the
 * WebP display copies beside it (low for thumbnails, high where a bigger view or a
 * fast connection wants it). The item stores all three public URLs; `image_url` is
 * the low WebP copy, so every existing screen renders WebP without changing.
 * A pasted external http(s) URL is kept as given — fetching someone else's server
 * from ours to convert it would be an SSRF hole.
 */
export type MenuImageFields = { image_url: string; image_high_url: string; image_original_url: string };

const isDisplayCopy = (key: string) => /-(low|high)\.webp$/i.test(key);

/** Stores an uploaded menu photo and its WebP copies. External URLs pass through. */
export const storeMenuImage = async (itemId: string, value: string): Promise<MenuImageFields> => {
  if (!value.startsWith("data:")) return { image_url: value, image_high_url: "", image_original_url: "" };
  const { mimeType, extension, bytes } = parseImageDataUrl(value);
  const key = `Menu/${itemId}-${Date.now()}.${extension}`;
  await r2.put(key, bytes, mimeType);
  try {
    const variants = await makeWebpVariants(bytes);
    await Promise.all([
      r2.put(webpKey(key, "low"), variants.low, "image/webp"),
      r2.put(webpKey(key, "high"), variants.high, "image/webp"),
    ]);
    return {
      image_url: r2.publicUrl(webpKey(key, "low")),
      image_high_url: r2.publicUrl(webpKey(key, "high")),
      image_original_url: r2.publicUrl(key),
    };
  } catch (error) {
    // Conversion must never lose the photo; the next list read retries it lazily.
    console.error("[webp] could not store menu display copies", key, error);
    return { image_url: r2.publicUrl(key), image_high_url: "", image_original_url: r2.publicUrl(key) };
  }
};

/**
 * Existing menu photos (stored before WebP) are converted the first time a list is
 * read: original untouched, copies stored beside it, the item's URLs updated in place.
 * Returns true when the document changed and should be saved back.
 */
export const ensureMenuImageWebp = async (doc: Record<string, any>): Promise<boolean> => {
  const key = r2.keyFromPublicUrl(doc.image_url);
  if (!key || isDisplayCopy(key)) return false;
  try {
    const original = await r2.getObject(key);
    if (!original) return false;
    const variants = await makeWebpVariants(original.bytes);
    await Promise.all([
      r2.put(webpKey(key, "low"), variants.low, "image/webp"),
      r2.put(webpKey(key, "high"), variants.high, "image/webp"),
    ]);
    doc.image_original_url = doc.image_url;
    doc.image_url = r2.publicUrl(webpKey(key, "low"));
    doc.image_high_url = r2.publicUrl(webpKey(key, "high"));
    return true;
  } catch (error) {
    console.error("[webp] could not convert existing menu photo", key, error);
    return false;
  }
};

/** Deletes a menu photo's original and both WebP copies. External URLs delete nothing. */
export const removeMenuImage = async (doc: Record<string, any> | null | undefined): Promise<void> => {
  if (!doc) return;
  const keys = new Set<string>();
  for (const field of ["image_url", "image_high_url", "image_original_url"]) {
    const key = r2.keyFromPublicUrl(doc[field]);
    if (key) keys.add(key);
  }
  // An original also owns its two copies, even if only its URL was stored.
  for (const key of [...keys]) {
    if (!isDisplayCopy(key)) {
      keys.add(webpKey(key, "low"));
      keys.add(webpKey(key, "high"));
    }
  }
  await Promise.all([...keys].map((key) => r2.remove(key)));
};
