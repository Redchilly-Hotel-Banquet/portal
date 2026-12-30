import { randomBytes } from "crypto";
import { NextResponse } from "next/server";
import { HttpError } from "@/server/httpError";
import { mongoConnection } from "@/server/mongo";
import { assertRoles, readSession } from "@/server/session";
import { resolveOutlets } from "@/server/utils/access";
import { outletDirectory, outletKeyOf } from "@/server/utils/outlets";
import { toObjectId } from "@/server/utils/objectId";
import { todayInIndia } from "@/server/modules/housekeeping/housekeeping.service";
import { r2 } from "@/server/storage/r2";
import { makeWebpVariants, webpKey } from "@/server/storage/webp";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from "@/lib/housekeeping";

// Photos and videos for room inspections. Sent as a file (not as text) so a video from a phone fits.
const ROLES = ["admin", "floor_manager", "housekeeping"];
const TYPES: Record<string, { ext: string; kind: "image" | "video" }> = {
  "image/jpeg": { ext: "jpg", kind: "image" },
  "image/png": { ext: "png", kind: "image" },
  "image/webp": { ext: "webp", kind: "image" },
  "video/mp4": { ext: "mp4", kind: "video" },
  "video/quicktime": { ext: "mov", kind: "video" },
  "video/webm": { ext: "webm", kind: "video" },
};
const KEY = /^Housekeeping\/[A-Za-z0-9_-]+\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]+\.[a-z0-9]{2,4}$/;

const fail = (error: unknown) => {
  if (error instanceof HttpError) return NextResponse.json({ error: error.message }, { status: error.statusCode });
  console.error("[housekeeping media]", error);
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
};

const signedIn = async (request: Request) => {
  const session = readSession(request);
  if (!session) throw new HttpError(401, "Missing or invalid authorization header");
  await mongoConnection.connect();
  await outletDirectory.load();
  const user = { ...session, outlets: await resolveOutlets(session.outlets) };
  assertRoles(user, ROLES);
  return user;
};

export const POST = async (request: Request) => {
  try {
    const user = await signedIn(request);
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Choose a photo or video.");
    // A phone may label a recording "video/3gpp" or leave the type blank; the matching extension decides then.
    const type = TYPES[file.type] ?? TYPES[file.name.toLowerCase().endsWith(".mp4") ? "video/mp4" : file.name.toLowerCase().endsWith(".mov") ? "video/quicktime" : ""];
    if (!type) throw new HttpError(400, "Use a JPG, PNG or WebP photo, or an MP4, MOV or WebM video.");
    if (file.size > (type.kind === "image" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES)) {
      throw new HttpError(400, type.kind === "image" ? "That photo is larger than 8 MB." : "That video is larger than 50 MB. Record a shorter one.");
    }
    const room = toObjectId(form.get("room_id"));
    const doc = room ? await mongoConnection.getDb().collection("rooms_tables").findOne({ _id: room }) : null;
    if (!doc || !(user.outlets.includes("all") || user.outlets.includes(outletKeyOf(doc.outlet_id)))) throw new HttpError(403, "You do not have access to this room.");
    const key = `Housekeeping/${outletKeyOf(doc.outlet_id)}/${todayInIndia()}/${randomBytes(9).toString("hex")}.${type.ext}`;
    const bytes = Buffer.from(await file.arrayBuffer());
    await r2.put(key, bytes, file.type && TYPES[file.type] ? file.type : type.kind === "video" ? "video/mp4" : "image/jpeg");
    if (type.kind === "image") {
      // WebP display copies beside the untouched original; rebuilt lazily if this fails.
      await makeWebpVariants(bytes)
        .then((variants) => Promise.all([
          r2.put(webpKey(key, "low"), variants.low, "image/webp"),
          r2.put(webpKey(key, "high"), variants.high, "image/webp"),
        ]))
        .catch((error) => console.error("[webp] could not store housekeeping display copies", key, error));
    }
    return NextResponse.json({ key, type: type.kind, name: file.name.slice(0, 80), size: file.size });
  } catch (error) {
    return fail(error);
  }
};

/**
 * Streams a stored photo or video back to a signed-in staff member of that branch.
 * Photos render as WebP: `variant=low` (default, thumbnails), `variant=high`
 * (enlarged view), `variant=original` only as an explicit download. Photos stored
 * before WebP convert on first read; the original is never modified. Videos and
 * the original download keep their own format.
 */
export const GET = async (request: Request) => {
  try {
    const user = await signedIn(request);
    const params = new URL(request.url).searchParams;
    const key = params.get("key") ?? "";
    if (!KEY.test(key)) throw new HttpError(400, "Invalid file.");
    const branch = key.split("/")[1];
    if (!(user.outlets.includes("all") || user.outlets.includes(branch))) throw new HttpError(403, "You do not have access to this file.");
    const variant = params.get("variant") ?? "low";
    const isImage = /\.(jpg|png|webp)$/i.test(key);
    if (isImage && (variant === "low" || variant === "high")) {
      const existing = await r2.getBytes(webpKey(key, variant));
      if (existing) {
        return new NextResponse(new Uint8Array(existing), { headers: { "Content-Type": "image/webp", "Cache-Control": "private, max-age=3600" } });
      }
      const original = await r2.getObject(key);
      if (!original) throw new HttpError(404, "File not found.");
      try {
        const variants = await makeWebpVariants(original.bytes);
        await Promise.all([
          r2.put(webpKey(key, "low"), variants.low, "image/webp"),
          r2.put(webpKey(key, "high"), variants.high, "image/webp"),
        ]).catch((error) => console.error("[webp] could not backfill housekeeping display copies", key, error));
        return new NextResponse(new Uint8Array(variants[variant]), { headers: { "Content-Type": "image/webp", "Cache-Control": "private, max-age=3600" } });
      } catch (error) {
        // Conversion must never hide a photo; fall through to the original below.
        console.error("[webp] could not convert housekeeping photo", key, error);
        return new NextResponse(new Uint8Array(original.bytes), { headers: { "Content-Type": original.contentType, "Cache-Control": "private, max-age=3600" } });
      }
    }
    const object = await r2.getObject(key);
    if (!object) throw new HttpError(404, "File not found.");
    const download = variant === "original";
    return new NextResponse(new Uint8Array(object.bytes), {
      headers: {
        "Content-Type": object.contentType,
        "Cache-Control": download ? "private, no-store" : "private, max-age=3600",
        ...(download ? { "Content-Disposition": `attachment; filename="${key.split("/").pop()}"` } : {}),
      },
    });
  } catch (error) {
    return fail(error);
  }
};

