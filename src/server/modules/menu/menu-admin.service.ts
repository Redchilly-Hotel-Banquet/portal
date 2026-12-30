import { mongoConnection } from "../../mongo";
import { HttpError } from "../../httpError";
import { normalizeDocument } from "../../utils/normalizers";
import { stringifyId, toObjectId } from "../../utils/objectId";
import { ensureMenuImageWebp, removeMenuImage, storeMenuImage } from "../../storage/menu-image";
import type { AuthenticatedUser } from "../../session";
import { assertAdmin, assertOutlet, isAdmin, outletFilter } from "../../utils/access";
import { ObjectId } from "mongodb";
import { outletDirectory, outletKeyOf } from "../../utils/outlets";
import { categoryNames } from "../../utils/menuRefs";

type ManageMenuItemRequest = {
  action?: "list" | "create" | "update" | "delete";
  id?: string;
  data?: Record<string, unknown>;
};

type Id = string | import("mongodb").ObjectId;

const resolveId = (value: unknown): Id => {
  const objectId = toObjectId(value);
  if (objectId) return objectId;
  if (typeof value === "string" && value.trim()) return value.trim();
  throw new HttpError(400, "Invalid menu item id");
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : undefined);

const money = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new HttpError(400, "Price must be a positive number");
  return Math.round(parsed * 100) / 100;
};

/** Whitelists writable fields. The public menu and orders read `price`, the admin form sends `base_price`; keep both in step. */
const sanitise = (data: Record<string, unknown>, requireCore: boolean) => {
  const out: Record<string, unknown> = {};

  const name = text(data.name);
  if (requireCore && !name) throw new HttpError(400, "Name is required");
  if (name !== undefined) out.name = name;

  const price = money(data.base_price ?? data.price);
  if (requireCore && price === undefined) throw new HttpError(400, "Price is required");
  if (price !== undefined) {
    out.price = price;
    out.base_price = price;
  }

  for (const key of ["description", "image_url"] as const) {
    const value = text(data[key]);
    if (value !== undefined) out[key] = value;
  }
  // The category and the branch are links by _id. (The category's name is not stored on the item.)
  if (data.category_id !== undefined) {
    const id = toObjectId(text(data.category_id));
    if (!id) throw new HttpError(400, "Choose a valid category");
    out.category_id = id;
  }
  if (data.outlet_id !== undefined) {
    const id = outletDirectory.idOf(text(data.outlet_id));
    if (!id) throw new HttpError(400, "Choose a valid branch");
    out.outlet_id = id;
  }
  if (requireCore && (!out.category_id || !out.outlet_id)) {
    throw new HttpError(400, "Category and outlet are required");
  }

  if (data.prep_time_minutes !== undefined) {
    const minutes = Number(data.prep_time_minutes);
    if (!Number.isFinite(minutes) || minutes < 0) throw new HttpError(400, "Invalid preparation time");
    out.prep_time_minutes = Math.round(minutes);
  }
  if (typeof data.is_veg === "boolean") out.is_veg = data.is_veg;
  if (typeof data.is_available === "boolean") out.is_available = data.is_available;
  return out;
};

/**
 * Menu photos live in R2 under Menu/<item id>-<timestamp>.<ext>; the item renders the
 * WebP display copies (see storage/menu-image). Pasted http(s) URLs are kept as given.
 * The timestamp makes a replaced photo a new URL, so caches never serve the old one.
 */

const present = (doc: Record<string, unknown>, names: Map<string, string>) => {
  const item = normalizeDocument(doc) as Record<string, unknown>;
  item.price = item.price ?? item.base_price ?? 0;
  if (item.category_id) item.category_id = stringifyId(item.category_id) ?? item.category_id;
  if (item.outlet_id) item.outlet_id = outletKeyOf(item.outlet_id) ?? item.outlet_id;
  item.category = names.get(String(doc.category_id ?? "")) ?? "";
  return item;
};

export const menuAdminService = {
  async manage(request: ManageMenuItemRequest, user: AuthenticatedUser) {
    const collection = mongoConnection.getDb().collection<{ _id?: Id } & Record<string, unknown>>("menu_items");

    switch (request.action) {
      case "list": {
        const docs = await collection.find(outletFilter(user)).sort({ created_at: -1 }).toArray();
        // Photos stored before WebP convert on first read; the original stays untouched.
        await Promise.all(docs.map(async (doc) => {
          if (await ensureMenuImageWebp(doc as Record<string, any>)) {
            await collection.updateOne({ _id: doc._id }, { $set: { image_url: doc.image_url, image_high_url: doc.image_high_url, image_original_url: doc.image_original_url } });
          }
        }));
        const names = await categoryNames(mongoConnection.getDb());
        const items = docs.map((doc) => present(doc, names));
        return { items, page: 1, pageSize: items.length, total: items.length, totalPages: 1 };
      }
      case "create": {
        assertAdmin(user, "add menu items");
        const data = sanitise(request.data ?? {}, true);
        assertOutlet(user, data.outlet_id);
        const now = new Date();
        const _id = new ObjectId();
        if (typeof data.image_url === "string") Object.assign(data, await storeMenuImage(String(_id), data.image_url));
        const doc = { _id, is_available: true, is_veg: true, ...data, created_at: now, updated_at: now };
        const result = await collection.insertOne(doc);
        return present({ _id: result.insertedId, ...doc }, await categoryNames(mongoConnection.getDb()));
      }
      case "update": {
        if (!request.id) throw new HttpError(400, "id is required for update action");
        const id = resolveId(request.id);
        const existing = await collection.findOne({ _id: id });
        if (!existing) throw new HttpError(404, "Menu item not found");
        assertOutlet(user, existing.outlet_id);
        if (!isAdmin(user)) {
          // Everyone else may only mark a dish available or sold out. Names, prices and photos are the administrator's.
          const keys = Object.keys(request.data ?? {});
          if (keys.length !== 1 || keys[0] !== "is_available") {
            throw new HttpError(403, "Only an administrator can edit menu items. You can mark a dish available or unavailable.");
          }
        }
        const data = sanitise(request.data ?? {}, false);
        if (data.outlet_id !== undefined) assertOutlet(user, data.outlet_id);
        if (typeof data.image_url === "string") Object.assign(data, await storeMenuImage(String(id), data.image_url));
        await collection.updateOne({ _id: id }, { $set: { ...data, updated_at: new Date() } });
        if (typeof data.image_url === "string" && data.image_url !== existing.image_url) {
          await removeMenuImage(existing as Record<string, any>);
        }
        return { success: true };
      }
      case "delete": {
        assertAdmin(user, "remove menu items");
        if (!request.id) throw new HttpError(400, "id is required for delete action");
        const target = await collection.findOne({ _id: resolveId(request.id) });
        if (target) assertOutlet(user, target.outlet_id);
        const removed = await collection.findOneAndDelete({ _id: resolveId(request.id) });
        if (!removed) throw new HttpError(404, "Menu item not found");
        await removeMenuImage(removed as Record<string, any>);
        return { success: true };
      }
      default:
        throw new HttpError(400, "Invalid action");
    }
  },
};
