import { createHash } from "crypto";
import { ObjectId } from "mongodb";
import { parseImageDataUrl, r2 } from "./r2";
import { makeWebpVariants, webpKey, webpKeys, type WebpVariant } from "./webp";

/**
 * Bucket layout for check-in files:
 *   Bookings/<YYYY-MM-DD the booking was created>/<booking id>/<file>
 * Mongo keeps only the reference ({ key, file_name, mime_type, uploaded_at }), never the image.
 *
 * Identity-document photos also get two WebP display copies beside the original
 * (<stem>-low.webp / <stem>-high.webp). Screens are handed the low copy, the enlarged
 * view the high copy, and the original is only ever served as an explicit download to
 * staff. Nothing here is public: files are read through the server, never by URL.
 */
export type StoredFile = {
  key?: string;
  data_url?: string;
  file_name?: string;
  mime_type?: string;
  uploaded_at?: string;
  /** Set on the copy handed to screens when data_url is a WebP display copy, not the original. */
  webp_display?: boolean;
};

type BookingLike = { _id: unknown; created_at?: unknown };

/** Calendar day in India, where the property is, so a late-night booking lands in the right folder. */
const dayFolder = (booking: BookingLike): string => {
  const raw = booking.created_at;
  let created = raw instanceof Date || typeof raw === "string" || typeof raw === "number" ? new Date(raw) : null;
  if (!created || Number.isNaN(created.getTime())) {
    created = booking._id instanceof ObjectId ? booking._id.getTimestamp() : new Date();
  }
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(created);
};

export const bookingFolder = (booking: BookingLike) => `Bookings/${dayFolder(booking)}/${String(booking._id)}`;

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "id";

/** "aadhar-guest-1", "passport-guest-2": named for what was uploaded. */
export const documentFileStem = (documentType: unknown, guestIndex: number) =>
  `${documentType === "Aadhar Card" ? "aadhar" : slug(String(documentType ?? ""))}-guest-${guestIndex + 1}`;

export const signatureFileStem = (guestIndex: number | "booking") =>
  guestIndex === "booking" ? "signature-booking" : `signature-guest-${guestIndex + 1}`;

/** Stores both WebP display copies for an original already in (or about to enter) the bucket. */
export const storeWebpVariants = async (originalKey: string, bytes: Buffer): Promise<void> => {
  const variants = await makeWebpVariants(bytes);
  await Promise.all([
    r2.put(webpKey(originalKey, "low"), variants.low, "image/webp"),
    r2.put(webpKey(originalKey, "high"), variants.high, "image/webp"),
  ]);
};

/** Deletes an original and its display copies. Missing objects are fine. */
export const removeStoredFile = async (key: string): Promise<void> => {
  await Promise.all([r2.remove(key), ...webpKeys(key).map((derivative) => r2.remove(derivative))]);
};

/**
 * Returns the reference to keep in Mongo. An inline data URL (new upload, or a record saved before
 * R2) is uploaded first; an existing reference is passed through untouched.
 * Document photos additionally get their WebP display copies at upload time.
 */
export const persistBookingFile = async (
  booking: BookingLike,
  stem: string,
  file: StoredFile | null | undefined,
  options: { document?: boolean } = {},
): Promise<StoredFile | null> => {
  if (!file) return null;
  const { data_url, webp_display: _display, ...ref } = file;
  if (!data_url) return file.key ? ref : null;

  const { mimeType, extension, bytes } = parseImageDataUrl(data_url);
  const key = `${bookingFolder(booking)}/${stem}.${extension}`;
  await r2.put(key, bytes, mimeType);
  if (options.document) {
    // A display copy must never fail the check-in; it is rebuilt lazily when first shown.
    await storeWebpVariants(key, bytes).catch((error) => console.error("[webp] could not store display copies", key, error));
  }
  // A different format or document type changes the key; drop the file it replaces, display copies included.
  if (ref.key && ref.key !== key) await removeStoredFile(ref.key);
  return { ...ref, key, mime_type: ref.mime_type || mimeType, uploaded_at: ref.uploaded_at ?? new Date().toISOString() };
};

/** The original bytes of a stored file, from R2 or from a legacy inline copy. */
export const storedFileBytes = async (file: StoredFile | null | undefined): Promise<{ bytes: Buffer; contentType: string } | null> => {
  if (!file) return null;
  if (file.key) return r2.getObject(file.key);
  if (file.data_url) {
    try {
      const { mimeType, bytes } = parseImageDataUrl(file.data_url);
      return { bytes, contentType: mimeType };
    } catch {
      return null;
    }
  }
  return null;
};

/**
 * One WebP display copy of a document photo, converting and storing both copies first
 * when they do not exist yet (photos uploaded before WebP). Null when the original is gone.
 */
export const documentWebp = async (file: StoredFile | null | undefined, variant: WebpVariant): Promise<Buffer | null> => {
  if (!file) return null;
  if (file.key) {
    const existing = await r2.getBytes(webpKey(file.key, variant));
    if (existing) return existing;
  }
  const original = await storedFileBytes(file);
  if (!original) return null;
  const variants = await makeWebpVariants(original.bytes);
  if (file.key) {
    await Promise.all([
      r2.put(webpKey(file.key, "low"), variants.low, "image/webp"),
      r2.put(webpKey(file.key, "high"), variants.high, "image/webp"),
    ]).catch((error) => console.error("[webp] could not backfill display copies", file.key, error));
  }
  return variants[variant];
};

const hydrateFile = async (file: StoredFile | null | undefined) => {
  if (!file?.key || file.data_url) return file;
  const data_url = await r2.getDataUrl(file.key);
  return data_url ? { ...file, data_url } : file;
};

/**
 * Document photos are handed to screens as the low WebP copy. If conversion fails for any
 * reason the original is shown instead, so a photo is never hidden by this optimisation.
 */
const hydrateDocumentFile = async (file: StoredFile | null | undefined) => {
  if (!file || (!file.key && !file.data_url)) return file;
  try {
    const low = await documentWebp(file, "low");
    if (low) return { ...file, data_url: `data:image/webp;base64,${low.toString("base64")}`, webp_display: true };
  } catch (error) {
    console.error("[webp] could not make display copy", file.key, error);
  }
  return hydrateFile(file);
};

/**
 * Hashes of a document photo's display copies. Screens only ever hold a display copy, so when
 * one is sent back unchanged (guest reordered, saved ID reused) it is recognised here and the
 * stored original is kept instead of the small copy quietly becoming the new original.
 */
export const displayCopyHashes = async (file: StoredFile | null | undefined): Promise<string[]> => {
  if (!file || (!file.key && !file.data_url)) return [];
  const hashes: string[] = [];
  for (const variant of ["low", "high"] as WebpVariant[]) {
    try {
      const bytes = await documentWebp(file, variant);
      if (bytes) hashes.push(createHash("sha256").update(bytes).digest("hex"));
    } catch (error) {
      console.error("[webp] could not hash display copy", file.key, error);
    }
  }
  return hashes;
};

export const imageDataUrlHash = (dataUrl: string): string | null => {
  if (!dataUrl.startsWith("data:image/webp;base64,")) return null;
  try {
    const { bytes } = parseImageDataUrl(dataUrl);
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    return null;
  }
};

/** Puts the images back inline so screens and invoices keep working unchanged; document photos as low WebP. */
export const hydrateCheckinDetails = async <T>(details: T): Promise<T> => {
  if (!details || typeof details !== "object") return details;
  const source = details as Record<string, any>;
  const guests = Array.isArray(source.guests)
    ? await Promise.all(
        source.guests.map(async (guest: any) => ({
          ...guest,
          document_image: await hydrateDocumentFile(guest?.document_image),
          document_images: Array.isArray(guest?.document_images) ? await Promise.all(guest.document_images.map((file: any) => hydrateDocumentFile(file))) : guest?.document_images,
          signature_image: await hydrateFile(guest?.signature_image),
        })),
      )
    : source.guests;
  return { ...source, guests, signature: await hydrateFile(source.signature) } as T;
};

export const hasStoredFile = (file: StoredFile | null | undefined) => Boolean(file?.key || file?.data_url);
