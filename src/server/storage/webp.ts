import sharp from "sharp";

/**
 * WebP display copies of identity-document photos, in two qualities:
 *   low  — lists, cards and the printed invoice (small, loads fast on any connection)
 *   high — the enlarged view on a good connection
 * The uploaded original is always kept untouched in R2; these are only for showing.
 * Derivatives live beside the original with a deterministic name, so no database
 * field is needed and an older photo can be converted the first time it is shown.
 */
export type WebpVariant = "low" | "high";

const VARIANTS: Record<WebpVariant, { width: number; quality: number }> = {
  low: { width: 480, quality: 55 },
  high: { width: 1280, quality: 82 },
};

/** "Bookings/…/aadhar-guest-1.jpg" -> "Bookings/…/aadhar-guest-1-low.webp" */
export const webpKey = (originalKey: string, variant: WebpVariant): string =>
  `${originalKey.replace(/\.[a-z0-9]+$/i, "")}-${variant}.webp`;

export const webpKeys = (originalKey: string): string[] => [webpKey(originalKey, "low"), webpKey(originalKey, "high")];

/**
 * Both display copies from the original bytes. EXIF orientation is applied and all
 * metadata (including any location tags) is dropped, so a display copy never carries
 * more about the guest than the picture itself.
 */
export const makeWebpVariants = async (bytes: Buffer): Promise<Record<WebpVariant, Buffer>> => {
  const make = ({ width, quality }: { width: number; quality: number }) =>
    sharp(bytes).rotate().resize({ width, withoutEnlargement: true }).webp({ quality }).toBuffer();
  const [low, high] = await Promise.all([make(VARIANTS.low), make(VARIANTS.high)]);
  return { low, high };
};

export const makeWebpVariant = async (bytes: Buffer, variant: WebpVariant): Promise<Buffer> => {
  const { width, quality } = VARIANTS[variant];
  return sharp(bytes).rotate().resize({ width, withoutEnlargement: true }).webp({ quality }).toBuffer();
};
