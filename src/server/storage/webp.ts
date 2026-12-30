import sharp from "sharp";

/**
 * WebP display copies of stored images, in two qualities:
 *   low  — lists, cards and the printed invoice (small, loads fast on any connection)
 *   high — the enlarged view on a good connection
 * The uploaded original is always kept untouched in R2; these are only for showing.
 * Derivatives live beside the original with a deterministic name, so no database
 * field is needed and an older image can be converted the first time it is shown.
 *
 * Signatures are line art: lossy WebP smudges thin strokes, so their copies are
 * lossless (still usually smaller than the PNG they came from) and wider, so the
 * printed signature stays crisp.
 */
export type WebpVariant = "low" | "high";
export type WebpKind = "photo" | "signature";

const VARIANTS: Record<WebpKind, Record<WebpVariant, { width: number; quality?: number; lossless?: boolean }>> = {
  photo: {
    low: { width: 480, quality: 55 },
    high: { width: 1280, quality: 82 },
  },
  signature: {
    low: { width: 720, lossless: true },
    high: { width: 1600, lossless: true },
  },
};

/** Signatures are recognised by their file stem ("signature-guest-1", "signature", …). */
export const webpKindOf = (keyOrStem: string | null | undefined): WebpKind =>
  /(^|\/)signature([-.]|$)/.test(keyOrStem ?? "") ? "signature" : "photo";

/** "Bookings/…/aadhar-guest-1.jpg" -> "Bookings/…/aadhar-guest-1-low.webp" */
export const webpKey = (originalKey: string, variant: WebpVariant): string =>
  `${originalKey.replace(/\.[a-z0-9]+$/i, "")}-${variant}.webp`;

export const webpKeys = (originalKey: string): string[] => [webpKey(originalKey, "low"), webpKey(originalKey, "high")];

/**
 * Both display copies from the original bytes. EXIF orientation is applied and all
 * metadata (including any location tags) is dropped, so a display copy never carries
 * more about the guest than the picture itself.
 */
export const makeWebpVariants = async (bytes: Buffer, kind: WebpKind = "photo"): Promise<Record<WebpVariant, Buffer>> => {
  const make = ({ width, quality, lossless }: { width: number; quality?: number; lossless?: boolean }) =>
    sharp(bytes).rotate().resize({ width, withoutEnlargement: true }).webp(lossless ? { lossless: true } : { quality }).toBuffer();
  const [low, high] = await Promise.all([make(VARIANTS[kind].low), make(VARIANTS[kind].high)]);
  return { low, high };
};

export const makeWebpVariant = async (bytes: Buffer, variant: WebpVariant, kind: WebpKind = "photo"): Promise<Buffer> => {
  const { width, quality, lossless } = VARIANTS[kind][variant];
  return sharp(bytes).rotate().resize({ width, withoutEnlargement: true }).webp(lossless ? { lossless: true } : { quality }).toBuffer();
};

/** A WebP data URL for an image that only exists inline (no bucket key), e.g. a stamped staff signature. */
export const webpDataUrl = async (bytes: Buffer, kind: WebpKind = "photo", variant: WebpVariant = "low"): Promise<string> =>
  `data:image/webp;base64,${(await makeWebpVariant(bytes, variant, kind)).toString("base64")}`;
