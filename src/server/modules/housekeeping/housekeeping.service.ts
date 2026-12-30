import { randomBytes } from "crypto";
import { HttpError } from "../../httpError";
import { mongoConnection } from "../../mongo";
import type { AuthenticatedUser } from "../../session";
import { assertAdmin, assertOutlet } from "../../utils/access";
import { stringifyId, toObjectId } from "../../utils/objectId";
import { outletDirectory, outletKeyOf } from "../../utils/outlets";
import { ANSWERS, DEFAULT_CHECKLISTS, MAX_MEDIA, type Answer, type MediaRef } from "../../../lib/housekeeping";
import { r2 } from "../../storage/r2";
import { webpKeys } from "../../storage/webp";

/**
 * Room inspections by the floor manager.
 *
 * A checklist (template) is a list of sections of inspection points. Check-in and check-out are there from the start;
 * administrators and floor managers can edit them and add their own. A "daily" checklist is done once per room per
 * day (saving again the same day replaces it). Any other checklist is a random inspection: it can be done on any
 * room, any number of times a day.
 *
 * An inspection is always dated the day it is filled in, and cannot be changed after that day. It keeps a copy of
 * the checklist's wording, so editing a checklist later never rewrites what was recorded. Photos and videos live in
 * the file store; the inspection keeps their keys.
 */
type Doc = Record<string, any>;

const TEMPLATES = "housekeeping_templates";
const COLLECTION = "housekeeping_inspections";
const ROOM_TYPES = ["ROOM", "room", "HOTEL_ROOM", "hotel_room"];
const MEDIA_KEY = /^Housekeeping\/[A-Za-z0-9_-]+\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]+\.[a-z0-9]{2,4}$/;
const db = () => mongoConnection.getDb();
const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);
export const todayInIndia = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

const dayOf = (value: unknown): string => {
  const raw = value === undefined || value === "" ? todayInIndia() : String(value).trim();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00Z`) : null;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw) throw new HttpError(400, "Choose a valid date.");
  if (raw > todayInIndia()) throw new HttpError(400, "The date cannot be in the future.");
  return raw;
};

const outletOf = (value: unknown, user: AuthenticatedUser) => {
  const outlet = outletDirectory.idOf(value);
  if (!outlet) throw new HttpError(400, "Choose a branch.");
  assertOutlet(user, outlet);
  return outlet;
};

const newId = () => `p${randomBytes(5).toString("hex")}`;

const templateOut = (doc: Doc) => ({
  id: stringifyId(doc._id),
  key: doc.key,
  title: doc.title,
  subtitle: doc.subtitle ?? "",
  daily: Boolean(doc.daily),
  active: doc.active !== false,
  builtin: Boolean(doc.builtin),
  sort_order: Number(doc.sort_order ?? 0),
  sections: doc.sections ?? [],
});

const inspectionOut = (doc: Doc) => ({
  id: stringifyId(doc._id),
  room_id: stringifyId(doc.room_id),
  room_code: doc.room_code,
  template_id: stringifyId(doc.template_id),
  template: doc.template,
  date: doc.date,
  answers: doc.answers ?? [],
  missing_items: doc.missing_items ?? "",
  damaged_items: doc.damaged_items ?? "",
  media: doc.media ?? [],
  issues: doc.issues ?? 0,
  inspected_by: doc.inspected_by?.name ?? "",
  created_at: doc.created_at,
  updated_at: doc.updated_at,
});

/** Puts the starting checklists in place the first time they are needed. */
const ensureTemplates = async () => {
  const col = db().collection(TEMPLATES);
  if ((await col.countDocuments({})) > 0) return;
  const now = new Date();
  await col.insertMany(DEFAULT_CHECKLISTS.map((entry, index) => ({ ...entry, active: true, builtin: true, sort_order: index, created_at: now, updated_at: now })));
};

const cleanSections = (value: unknown) => {
  const sections = Array.isArray(value) ? value : [];
  if (sections.length === 0 || sections.length > 20) throw new HttpError(400, "A checklist needs between 1 and 20 sections.");
  const seen = new Set<string>();
  const out = sections.map((section: Doc, sectionIndex: number) => {
    const title = text(section?.title, 60);
    if (!title) throw new HttpError(400, `Section ${sectionIndex + 1} needs a name.`);
    const items = (Array.isArray(section?.items) ? section.items : []).map((item: Doc) => {
      const label = text(item?.text, 140);
      let id = /^[A-Za-z0-9_-]{1,24}$/.test(String(item?.id ?? "")) ? String(item.id) : newId();
      if (seen.has(id)) id = newId();
      seen.add(id);
      return { id, text: label };
    });
    if (items.some((item: Doc) => !item.text)) throw new HttpError(400, `A point in "${title}" is empty. Fill it in or remove it.`);
    if (items.length === 0) throw new HttpError(400, `Section "${title}" needs at least one point.`);
    return { title, items };
  });
  if (out.reduce((sum, section) => sum + section.items.length, 0) > 150) throw new HttpError(400, "A checklist can have at most 150 points.");
  return out;
};

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "inspection";

export const housekeepingService = {
  async handle(request: Doc, user: AuthenticatedUser) {
    await outletDirectory.load();
    switch (request?.action) {
      // Viewing or changing the checklists themselves is for administrators only.
      case "templates":
        assertAdmin(user, "view the housekeeping checklists");
        return this.templates(request);
      case "template_save":
        assertAdmin(user, "change the housekeeping checklists");
        return this.saveTemplate(request);
      case "template_delete":
        assertAdmin(user, "change the housekeeping checklists");
        return this.deleteTemplate(request);
      case "rooms":
        return this.rooms(request, user);
      case "get":
        return this.get(request, user);
      case "save":
        return this.save(request, user);
      default:
        throw new HttpError(400, "Invalid action");
    }
  },

  async templates(request: Doc) {
    await ensureTemplates();
    const filter = request.all ? {} : { active: { $ne: false } };
    const docs = await db().collection(TEMPLATES).find(filter).sort({ sort_order: 1, created_at: 1 }).toArray();
    return { templates: docs.map(templateOut) };
  },

  async saveTemplate(request: Doc) {
    await ensureTemplates();
    const title = text(request.title, 80);
    if (!title) throw new HttpError(400, "Give the checklist a name.");
    const fields = { title, subtitle: text(request.subtitle, 160), daily: Boolean(request.daily), active: request.active !== false, sections: cleanSections(request.sections), updated_at: new Date() };
    const col = db().collection(TEMPLATES);
    if (request.id) {
      const id = toObjectId(request.id);
      const current = id ? await col.findOne({ _id: id }) : null;
      if (!id || !current) throw new HttpError(404, "Checklist not found.");
      await col.updateOne({ _id: id }, { $set: fields });
      return { template: templateOut((await col.findOne({ _id: id }))!) };
    }
    const last = await col.find({}).sort({ sort_order: -1 }).limit(1).toArray();
    const doc = { ...fields, key: `${slug(title)}-${randomBytes(2).toString("hex")}`, builtin: false, sort_order: Number(last[0]?.sort_order ?? 0) + 1, created_at: new Date() };
    const { insertedId } = await col.insertOne(doc);
    return { template: templateOut({ ...doc, _id: insertedId }) };
  },

  async deleteTemplate(request: Doc) {
    const id = toObjectId(request.id);
    const current = id ? await db().collection(TEMPLATES).findOne({ _id: id }) : null;
    if (!id || !current) throw new HttpError(404, "Checklist not found.");
    if (current.builtin) throw new HttpError(400, "Check-in and check-out come with the app. Switch them off instead of deleting them.");
    await db().collection(TEMPLATES).deleteOne({ _id: id });
    return { ok: true };
  },

  /** Every room of a branch with what has been inspected on the day. */
  async rooms(request: Doc, user: AuthenticatedUser) {
    await ensureTemplates();
    const outlet = outletOf(request.outlet_id, user);
    const date = dayOf(request.date);
    const [rooms, done, templates] = await Promise.all([
      db().collection("rooms_tables").find({ outlet_id: outlet, is_active: true, type: { $in: ROOM_TYPES } }).toArray(),
      db().collection(COLLECTION).find({ outlet_id: outlet, date }).toArray(),
      db().collection(TEMPLATES).find({ active: { $ne: false } }).sort({ sort_order: 1, created_at: 1 }).toArray(),
    ]);
    const dailyIds = new Set(templates.filter((entry) => entry.daily).map((entry) => stringifyId(entry._id)));
    return {
      date,
      today: todayInIndia(),
      templates: templates.map(templateOut),
      rooms: rooms
        .map((room) => {
          const id = stringifyId(room._id);
          const mine = done.filter((entry) => stringifyId(entry.room_id) === id);
          return {
            id,
            code: String(room.code ?? ""),
            floor: String(room.floor ?? "").trim(),
            // Per daily checklist: has it been done today, and with how many "No" answers.
            daily: Object.fromEntries(mine.filter((entry) => dailyIds.has(stringifyId(entry.template_id))).map((entry) => [stringifyId(entry.template_id), { inspection_id: stringifyId(entry._id), issues: Number(entry.issues ?? 0) }])),
            // Random inspections done on this room today.
            random: mine.filter((entry) => !dailyIds.has(stringifyId(entry.template_id))).map((entry) => ({ inspection_id: stringifyId(entry._id), template_id: stringifyId(entry.template_id), title: entry.template?.title ?? "Inspection", issues: Number(entry.issues ?? 0) })),
          };
        })
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })),
    };
  },

  async room(id: unknown, user: AuthenticatedUser) {
    const objectId = toObjectId(id);
    const room = objectId ? await db().collection("rooms_tables").findOne({ _id: objectId }) : null;
    if (!room || !ROOM_TYPES.includes(String(room.type))) throw new HttpError(404, "Room not found.");
    assertOutlet(user, room.outlet_id);
    return room;
  },

  /** One saved inspection, by id. */
  async get(request: Doc, user: AuthenticatedUser) {
    const id = toObjectId(request.inspection_id);
    const doc = id ? await db().collection(COLLECTION).findOne({ _id: id }) : null;
    if (!doc) throw new HttpError(404, "Inspection not found.");
    assertOutlet(user, doc.outlet_id);
    return { inspection: inspectionOut(doc) };
  },

  async save(request: Doc, user: AuthenticatedUser) {
    const room = await this.room(request.room_id, user);
    const templateId = toObjectId(request.template_id);
    const template = templateId ? await db().collection(TEMPLATES).findOne({ _id: templateId }) : null;
    if (!template) throw new HttpError(404, "Checklist not found.");
    // The date is the day it is filled in. Nobody can pick it or change it afterwards.
    const date = todayInIndia();
    const col = db().collection(COLLECTION);

    let existing: Doc | null = null;
    if (request.inspection_id) {
      const id = toObjectId(request.inspection_id);
      existing = id ? await col.findOne({ _id: id }) : null;
      if (!existing || stringifyId(existing.room_id) !== stringifyId(room._id)) throw new HttpError(404, "Inspection not found.");
      if (existing.date !== date) throw new HttpError(403, "An inspection cannot be changed after the day it was filled in.");
    } else if (template.daily) {
      existing = await col.findOne({ room_id: room._id, template_id: template._id, date });
    }

    // Every point needs an answer, and a "No" needs a note saying what is wrong or what was done about it.
    const incoming = new Map<string, Doc>();
    for (const entry of Array.isArray(request.answers) ? request.answers : []) incoming.set(String(entry?.id), entry);
    const answers = template.sections.flatMap((section: Doc) =>
      section.items.map((item: Doc) => {
        const entry = incoming.get(item.id);
        const answer = entry?.answer as Answer | undefined;
        if (!answer || !(ANSWERS as readonly string[]).includes(answer)) throw new HttpError(400, `Mark an answer for: ${item.text}.`);
        const remarks = text(entry?.remarks, 200);
        if (answer === "no" && !remarks) throw new HttpError(400, `Add a remark for: ${item.text}.`);
        return { id: item.id, section: section.title, text: item.text, answer, remarks };
      }),
    );

    const outletKey = outletKeyOf(room.outlet_id);
    const media = (Array.isArray(request.media) ? request.media : []).slice(0, MAX_MEDIA).map((entry: Doc): MediaRef => {
      const key = String(entry?.key ?? "");
      if (!MEDIA_KEY.test(key) || !key.startsWith(`Housekeeping/${outletKey}/`)) throw new HttpError(400, "A photo or video is not valid. Remove it and add it again.");
      return { key, type: entry.type === "video" ? "video" : "image", name: text(entry?.name, 80), size: Math.max(0, Number(entry?.size) || 0) };
    });

    const now = new Date();
    const fields = {
      outlet_id: room.outlet_id,
      room_code: String(room.code ?? ""),
      floor: String(room.floor ?? "").trim(),
      template_id: template._id,
      template: { key: template.key, title: template.title, subtitle: template.subtitle ?? "", daily: Boolean(template.daily), sections: template.sections.map((section: Doc) => section.title) },
      answers,
      missing_items: text(request.missing_items, 500),
      damaged_items: text(request.damaged_items, 500),
      media,
      issues: answers.filter((entry: Doc) => entry.answer === "no").length,
      inspected_by: { id: toObjectId(user.id) ?? user.id, name: user.name },
      updated_at: now,
    };
    // Media removed from the inspection is deleted from the bucket on save (original
    // and WebP copies), so removed photos do not linger. Cancelling the form keeps them.
    if (existing && Array.isArray(existing.media)) {
      const kept = new Set(media.map((entry) => entry.key));
      const removed = existing.media.map((entry: Doc) => String(entry?.key ?? "")).filter((key: string) => key && !kept.has(key) && MEDIA_KEY.test(key));
      await Promise.all(removed.flatMap((key: string) => [r2.remove(key), ...webpKeys(key).map((derivative) => r2.remove(derivative))]));
    }
    let saved: Doc | null;
    if (existing) {
      await col.updateOne({ _id: existing._id }, { $set: fields });
      saved = await col.findOne({ _id: existing._id });
    } else {
      const { insertedId } = await col.insertOne({ ...fields, room_id: room._id, date, created_at: now });
      saved = await col.findOne({ _id: insertedId });
    }
    return { inspection: inspectionOut(saved!) };
  },
};
