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
    await r2.put(key, Buffer.from(await file.arrayBuffer()), file.type && TYPES[file.type] ? file.type : type.kind === "video" ? "video/mp4" : "image/jpeg");
    return NextResponse.json({ key, type: type.kind, name: file.name.slice(0, 80), size: file.size });
  } catch (error) {
    return fail(error);
  }
};

/** Streams a stored photo or video back to a signed-in staff member of that branch. */
export const GET = async (request: Request) => {
  try {
    const user = await signedIn(request);
    const key = new URL(request.url).searchParams.get("key") ?? "";
    if (!KEY.test(key)) throw new HttpError(400, "Invalid file.");
    const branch = key.split("/")[1];
    if (!(user.outlets.includes("all") || user.outlets.includes(branch))) throw new HttpError(403, "You do not have access to this file.");
    const object = await r2.getObject(key);
    if (!object) throw new HttpError(404, "File not found.");
    return new NextResponse(new Uint8Array(object.bytes), { headers: { "Content-Type": object.contentType, "Cache-Control": "private, max-age=3600" } });
  } catch (error) {
    return fail(error);
  }
};
