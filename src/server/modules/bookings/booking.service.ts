import { randomUUID } from "crypto";
import { signatureOf } from "../staff/staff-signature.service";
import { mongoConnection } from "../../mongo";
import { unseal } from "../../crypto";
import { HttpError } from "../../httpError";
import { AuthenticatedUser } from "../../session";
import { matchesLastName } from "../../utils/dates";
import { normalizeDocument } from "../../utils/normalizers";
import { stringifyId, toObjectId } from "../../utils/objectId";
import { configService } from "../config/config.service";
import { DEFAULT_CHECKIN_RULES } from "../../../lib/checkin-rules";
import { assignedRoomIds, bookingViewForWindow, currentRoomIds, isCheckinLocked, roomsHeldDuring, staySegments, type StaySegment } from "../../utils/roomAssignments";
import { ensureUniqueCheckinId } from "../../utils/checkinId";
import { reconcileSegments, stayExtension, type ExtendRequest } from "./stay-extension";
import { assertAdmin, assertOutlet } from "../../utils/access";
import { normalisePhone } from "../../../lib/phone";
import { photoSpecsFor } from "../../../lib/document-types";
import { outletDirectory, outletKeyOf } from "../../utils/outlets";
import { storeBookingRefs, whoRef } from "../../utils/bookingRefs";
import { computeGst, type GstSummary } from "../../utils/gst";
import { variablesForOutlet } from "../../../lib/template-variables";
import { messageCheckinTime, resolveStayTimes, stayPhase, stayWindow, type StayTimes } from "../../../lib/stay-times";
import { PAYMENT_MODE_VALUES, type PaymentLine } from "../../../lib/payment-modes";
import {
  displayCopyHashes,
  documentFileStem,
  documentWebp,
  hasStoredFile,
  hydrateCheckinDetails,
  imageDataUrlHash,
  persistBookingFile,
  removeStoredFile,
  signatureFileStem,
  storedFileBytes,
  type StoredFile,
} from "../../storage/booking-media";

type FlexibleId = string | import("mongodb").ObjectId;

type BookingRecord = Record<string, unknown> & {
  _id: FlexibleId;
  room_id?: FlexibleId;
  room_ids?: FlexibleId[];
  rooms_allocated?: Array<Record<string, unknown>>;
  outlet_id?: FlexibleId;
  checkin_details?: Record<string, unknown>;
  booking_code?: string;
  user_id?: string;
  guest_email?: unknown;
};

type RoomRecord = Record<string, unknown> & {
  _id: FlexibleId;
};

type OutletRecord = Record<string, unknown> & {
  _id: FlexibleId;
};

type ManageBookingsRequest = ExtendRequest & {
  action: "list" | "update_status" | "update_amount" | "extension_options" | "extend_stay" | "update_stay_rate" | "split_stay_lines" | "discard_new" | "add_extra_charge" | "remove_extra_charge";
  status?: string;
  description?: string;
  amount?: number | string;
  chargeId?: string;
  totalAmount?: number;
};

type CheckinRequest = {
  action: "admin-fetch" | "submit" | "lookup" | "change-room";
  bookingId?: string;
  /** change-room: the rooms the booking should now hold, and why they changed. */
  roomIds?: string[];
  reason?: string;
  bookingCode?: string;
  checkinData?: Record<string, unknown>;
  markAsCheckedIn?: boolean;
  lastName?: string;
};

type BillingRequest = {
  bookingId?: string;
  action?: "checkout";
  /** How the guest paid, required to check out. The amounts must add up to the total payable. */
  payments?: Array<{ mode?: string; amount?: number | string; reference?: string }>;
};

type CreatePublicBookingRequest = {
  outlet_id?: string;
  outletId?: string;
  rooms_requested?: number;
  roomsRequested?: number;
  preferred_room_type?: string;
  preferredRoomType?: string;
  preferred_categories?: Record<string, unknown>;
  guest_name?: string;
  guest_email?: string;
  guest_phone?: string;
  check_in_date?: string;
  check_out_date?: string;
  number_of_guests?: number;
  total_amount?: number;
  totalAmount?: number;
  room_total?: number;
  roomTotal?: number;
  guests_count?: number;
  guestsCount?: number;
  special_requests?: string;
  specialRequests?: string;
  is_ota?: boolean;
  ota_name?: string;
  ota_payment_status?: string;
  additional_charge?: number | string;
  additional_charge_reason?: string;
};

type OrderDocument = {
  _id: string | import("mongodb").ObjectId;
  total?: number;
  subtotal?: number;
  status?: string;
  created_at?: string | Date;
  booking_id?: string | import("mongodb").ObjectId;
};

const ORDER_STATUSES_TO_INCLUDE = new Set([
  "PENDING",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "DELIVERED",
  "ORDER_FINISHED",
]);

// Old records may still say PENDING; they count as confirmed (see scripts/confirm-pending-bookings.mjs).
const ACTIVE_BOOKING_STATUSES = new Set(["PENDING", "CONFIRMED", "CHECKED_IN"]);
const withoutPending = (status: unknown): string => {
  const value = typeof status === "string" ? status.trim().toUpperCase() : "";
  return value === "PENDING" ? "CONFIRMED" : value;
};
const MAX_DATA_URL_LENGTH = 10_000_000;
const DAY_IN_MS = 86_400_000;

const formatStayMoment = (instant: number): string =>
  new Date(instant).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" });

/** The branch's check-in and check-out times; a booking's outlet_id is the branch's _id. */
const outletStayTimes = async (outletId: unknown): Promise<StayTimes> => {
  const id = outletDirectory.idOf(outletId);
  if (!id) return resolveStayTimes();
  const outlet = await mongoConnection.getDb().collection("outlets").findOne({ _id: id } as any);
  return resolveStayTimes(outlet as Record<string, unknown> | null);
};

/**
 * A guest can only be checked in between the booking's check-in day at the branch's check-in time and its
 * check-out day at the branch's check-out time. After that the stay is over: reception marks it Cancelled
 * (guest never came) or Checked out (guest stayed but was never checked in).
 */
const assertWithinStay = async (booking: object) => {
  const { check_in_date, check_out_date, outlet_id } = booking as Record<string, unknown>;
  const times = await outletStayTimes(outlet_id);
  const window = stayWindow(check_in_date as string | number | Date | undefined, check_out_date as string | number | Date | undefined, times);
  if (!window) return;
  const now = Date.now();
  if (now >= window.endsAt) {
    throw new HttpError(
      409,
      `The stay for this booking ended on ${formatStayMoment(window.endsAt)}, so it can no longer be checked in. Mark it Cancelled, or Checked out if the guest did stay.`,
    );
  }
  if (now < window.opensAt) {
    throw new HttpError(409, `Check-in for this booking opens on ${formatStayMoment(window.opensAt)}.`);
  }
};

const toNumber = (value: unknown, fallback = 0): number => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
};

const normaliseString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const toPositiveInt = (value: unknown, fallback = 0): number => {
  const numeric = Math.floor(toNumber(value, fallback));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
};

const normaliseId = (value: unknown): string | undefined => {
  if (!value) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "object" && value) {
    const maybe = (value as { toString?: () => string }).toString?.();
    if (maybe && maybe !== "[object Object]") {
      return maybe;
    }
    const oid = (value as { $oid?: string }).$oid;
    if (typeof oid === "string") return oid;
  }
  return undefined;
};

/** Optional phone number, stored with its country dial code ("+919876543210"). Null when blank. */
const normaliseGuestPhone = (value: unknown, label: string): string | null => {
  const raw = normaliseString(value);
  if (!raw) return null;
  const phone = normalisePhone(raw);
  if (!phone) throw new HttpError(400, `${label}: enter a valid phone number, or leave it blank.`);
  return phone;
};

/** Validates how the guest paid. Amounts are checked against the total once the bill is known. */
const parsePayments = (raw: BillingRequest["payments"]): PaymentLine[] => {
  const entries = Array.isArray(raw) ? raw.slice(0, 10) : [];
  if (entries.length === 0) throw new HttpError(400, "Choose how the guest paid before checking out.");
  return entries.map((entry) => {
    const mode = String(entry?.mode ?? "");
    if (!PAYMENT_MODE_VALUES.includes(mode)) throw new HttpError(400, "Choose a payment source for every payment.");
    const amount = Math.round(Number(entry?.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, "Every payment needs an amount above zero.");
    const reference = typeof entry?.reference === "string" ? entry.reference.trim().slice(0, 80) : "";
    return { mode, amount, reference: reference || null };
  });
};

const sanitiseDataUrl = (value: unknown) => {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith("data:")) return null;
  if (trimmed.length > MAX_DATA_URL_LENGTH) {
    throw new HttpError(
      400,
      "Uploaded file is too large. Please keep uploads under 7MB.",
    );
  }
  return trimmed;
};

const sanitisePreferredCategories = (
  raw: unknown,
  fallbackCategory: string | null,
  fallbackCount: number,
): Record<string, number> | null => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (fallbackCategory && fallbackCount > 0) {
      return { [fallbackCategory]: fallbackCount };
    }
    return null;
  }

  const entries = Object.entries(raw as Record<string, unknown>).reduce<
    Record<string, number>
  >((acc, [key, value]) => {
    const normalisedKey = normaliseString(key);
    if (!normalisedKey) return acc;
    const count = toPositiveInt(value, 0);
    if (count <= 0) return acc;
    acc[normalisedKey] = (acc[normalisedKey] ?? 0) + count;
    return acc;
  }, {});

  if (Object.keys(entries).length > 0) {
    return entries;
  }

  if (fallbackCategory && fallbackCount > 0) {
    return { [fallbackCategory]: fallbackCount };
  }

  return null;
};

const generateBookingCodeCandidate = () => {
  const timestampPart = Date.now().toString(36).toUpperCase().slice(-3);
  const randomPart = Math.random()
    .toString(36)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 3);
  const paddedRandom = randomPart.padEnd(3, "X");
  return `RC-${timestampPart}${paddedRandom}`;
};

const ensureUniqueBookingCode = async (
  collection: import("mongodb").Collection<BookingRecord>,
) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const code = generateBookingCodeCandidate();
    const existing = await collection.findOne(
      { booking_code: code } as import("mongodb").Filter<BookingRecord>,
      { projection: { _id: 1 } },
    );
    if (!existing) return code;
  }
  throw new HttpError(
    500,
    "Unable to generate booking code. Please try again.",
  );
};

const ensureObjectId = (value: unknown, message: string) => {
  const resolved = toObjectId(value);
  if (!resolved) {
    throw new HttpError(400, message);
  }
  return resolved;
};

const resolveDocumentId = (value: unknown, message: string): FlexibleId => {
  const objectId = toObjectId(value);
  if (objectId) return objectId;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length) return trimmed;
  }
  throw new HttpError(400, message);
};

const computeAvailableRooms = async (
  db: import("mongodb").Db,
  booking: BookingRecord,
) => {
  const roomsCollection = db.collection<RoomRecord>("rooms_tables");
  const bookingsCollection = db.collection<BookingRecord>("bookings");

  const outletId = booking?.outlet_id;
  const checkInDate = booking?.check_in_date
    ? new Date(booking.check_in_date as string)
    : null;
  const checkOutDate = booking?.check_out_date
    ? new Date(booking.check_out_date as string)
    : null;

  if (
    !outletId ||
    !checkInDate ||
    !checkOutDate ||
    Number.isNaN(checkInDate.getTime()) ||
    Number.isNaN(checkOutDate.getTime())
  ) {
    return [] as Array<{
      id: string;
      code: string;
      type?: string;
      room_type?: string;
      occupancy?: number;
      price_per_night?: number;
      level?: string;
      isAssignedToBooking: boolean;
      isOccupiedByAnother: boolean;
    }>;
  }

  const allRooms = await roomsCollection
    .find({
      outlet_id: outletId,
      is_active: { $ne: false },
      type: { $in: ["ROOM", "room", "HOTEL_ROOM", "hotel_room"] },
    })
    .toArray();

  const otherBookings = await bookingsCollection
    .find({
      outlet_id: outletId,
      status: { $in: Array.from(ACTIVE_BOOKING_STATUSES) },
      _id: { $ne: booking._id as any },
    })
    .toArray();

  const overlappingRoomIds = new Set<string>();
  otherBookings.forEach((candidate) => {
    const otherCheckIn = candidate?.check_in_date
      ? new Date(candidate.check_in_date as string | number | Date)
      : null;
    const otherCheckOut = candidate?.check_out_date
      ? new Date(candidate.check_out_date as string | number | Date)
      : null;
    if (
      !otherCheckIn ||
      !otherCheckOut ||
      Number.isNaN(otherCheckIn.getTime()) ||
      Number.isNaN(otherCheckOut.getTime())
    ) {
      return;
    }

    const overlaps =
      otherCheckIn <= checkOutDate && otherCheckOut >= checkInDate;
    if (!overlaps) return;

    // A stay that moved rooms only holds each room for its own nights.
    roomsHeldDuring(candidate, checkInDate, checkOutDate, true).forEach((id) => overlappingRoomIds.add(id));
  });

  const bookingRoomIds = new Set<string>(assignedRoomIds(booking));

  const collator = new Intl.Collator("en", {
    numeric: true,
    sensitivity: "base",
  });
  return allRooms
    .map((room: any) => {
      const id = normaliseId(room?._id);
      if (!id) return null;
      return {
        id,
        code: String(room.code ?? ""),
        type: room.type ? String(room.type) : undefined,
        room_type: room.room_type ? String(room.room_type) : undefined,
        occupancy: room.occupancy != null ? Number(room.occupancy) : undefined,
        price_per_night:
          room.price_per_night != null
            ? Number(room.price_per_night)
            : undefined,
        level: room.level ? String(room.level) : undefined,
        isAssignedToBooking: bookingRoomIds.has(id),
        isOccupiedByAnother:
          overlappingRoomIds.has(id) && !bookingRoomIds.has(id),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .sort((a, b) => collator.compare(a.code ?? "", b.code ?? ""));
};

const serialiseBookingDetailed = (doc: Record<string, unknown>, includeCheckinId = false) => {
  const clone = { ...doc } as Record<string, unknown>;
  if (clone.status) clone.status = withoutPending(clone.status);
  if (!includeCheckinId) delete clone.checkin_id;
  const id = stringifyId(clone._id) ?? stringifyId(clone.id);
  if (id) {
    clone.id = id;
    clone._id = id;
  } else {
    delete clone._id;
  }
  if (clone.outlet_id) clone.outlet_id = outletKeyOf(clone.outlet_id) ?? clone.outlet_id;

  if (clone.room_id) {
    const roomId = stringifyId(clone.room_id);
    clone.room_id = roomId ?? clone.room_id;
  }

  if (Array.isArray(clone.room_ids)) {
    clone.room_ids = clone.room_ids
      .map((value: unknown) => stringifyId(value) ?? normaliseId(value))
      .filter((value): value is string => Boolean(value));
  }

  if (Array.isArray(clone.rooms_allocated)) {
    clone.rooms_allocated = clone.rooms_allocated.map((entry: any) => {
      if (!entry) return entry;
      const { _id: entryId, room_id: entryRoomId, ...rest } = entry;
      const mapped: Record<string, unknown> = { ...rest };
      const resolvedId = stringifyId(entryId) ?? normaliseId(entryId);
      if (resolvedId) mapped.id = resolvedId;
      const resolvedRoomId =
        stringifyId(entryRoomId) ?? normaliseId(entryRoomId);
      if (resolvedRoomId) mapped.room_id = resolvedRoomId;
      return mapped;
    });
  }

  return clone;
};
const serialiseEmbedded = (doc: any) => {
  if (!doc) return null;
  const { wifi_name, wifi_password, wifi_floors, welcome_message, whatsapp_template, ...safe } = doc;
  const normalised = normalizeDocument(safe);
  if (!normalised) return null;
  return { ...normalised, id: normalised.id ?? stringifyId(doc?._id) ?? "", ...((normalised as any).outlet_id ? { outlet_id: outletKeyOf((normalised as any).outlet_id) ?? (normalised as any).outlet_id } : {}) };
};


const last4 = (value: unknown): string | null => {
  const digits = String(value ?? "").replace(/\s|-/g, "");
  return digits.length >= 4 ? digits.slice(-4) : digits || null;
};

/**
 * What a check-in record looks like to someone who only proved they know the booking code and last
 * name: who is staying and what is on file, but never the ID photos, numbers or signatures.
 */
const summariseCheckin = (details: Record<string, any> | null | undefined) => {
  if (!details) return null;
  const { guests, signature, staff_signature: _staffSignature, ...rest } = details;
  return {
    ...rest,
    guests: (Array.isArray(guests) ? guests : []).map((guest: any) => ({
      full_name: guest?.full_name ?? "",
      document_type: guest?.document_type ?? "",
      document_number_last4: last4(guest?.document_number),
      has_document_image: hasStoredFile(guest?.document_image) || (Array.isArray(guest?.document_images) && guest.document_images.some((file: any) => hasStoredFile(file))),
      has_signature: hasStoredFile(guest?.signature_image),
    })),
    has_signature: hasStoredFile(signature),
  };
};

/** The check-in ID is a credential for ordering to the room, so only staff-facing responses carry it. */
const normaliseBooking = (doc: any, includeCheckinId = false) => {
  if (!doc) return null;
  const { guest_token, checkin_id, ...rest } = doc;
  if (includeCheckinId && checkin_id) rest.checkin_id = checkin_id;
  const normalised = normalizeDocument(rest);
  if (!normalised) return null;
  if (normalised.status) normalised.status = withoutPending(normalised.status);
  if ((normalised as any).outlet_id) (normalised as any).outlet_id = outletKeyOf((normalised as any).outlet_id) ?? (normalised as any).outlet_id;
  const primaryRoomId = stringifyId(rest.room_id);
  if (primaryRoomId) normalised.room_id = primaryRoomId;
  if (Array.isArray(normalised.room_ids)) {
    normalised.room_ids = normalised.room_ids.map(
      (rid: any) => stringifyId(rid) ?? String(rid ?? ""),
    );
  }
  return normalised;
};

export class BookingService {
  async createPublic(request: CreatePublicBookingRequest, userId?: string | null, staff = false) {
    const outletIdRaw = normaliseString(
      request?.outlet_id ?? request?.outletId,
    );
    if (!outletIdRaw) {
      throw new HttpError(400, "outlet_id is required");
    }
    const outletRef = outletDirectory.idOf(outletIdRaw);
    if (!outletRef) throw new HttpError(400, "Unknown branch");

    const checkInRaw = request?.check_in_date;
    const checkOutRaw = request?.check_out_date;
    if (!checkInRaw || !checkOutRaw) {
      throw new HttpError(400, "check_in_date and check_out_date are required");
    }

    const checkIn = new Date(checkInRaw);
    const checkOut = new Date(checkOutRaw);
    if (Number.isNaN(checkIn.getTime()) || Number.isNaN(checkOut.getTime())) {
      throw new HttpError(400, "Invalid check-in or check-out date");
    }
    if (checkOut <= checkIn) {
      throw new HttpError(400, "check_out_date must be after check_in_date");
    }

    const roomsRequested =
      toPositiveInt(request?.rooms_requested, 0) ||
      toPositiveInt(request?.roomsRequested, 0);
    if (roomsRequested <= 0) {
      throw new HttpError(400, "rooms_requested must be a positive number");
    }

    const guestsCount =
      toPositiveInt(request?.number_of_guests, 0) ||
      toPositiveInt(request?.guests_count, 0) ||
      toPositiveInt(request?.guestsCount, 0);
    if (guestsCount <= 0) {
      throw new HttpError(400, "number_of_guests must be a positive number");
    }

    const totalAmountRaw =
      request?.total_amount ??
      request?.totalAmount ??
      request?.room_total ??
      request?.roomTotal;
    const totalAmount = Number(totalAmountRaw ?? 0);
    if (totalAmount < 0 || Number.isNaN(totalAmount)) {
      throw new HttpError(
        400,
        "total_amount must be zero or a positive number",
      );
    }

    const preferredRoomType = normaliseString(
      request?.preferred_room_type ?? request?.preferredRoomType,
    );

    if (!preferredRoomType) {
      throw new HttpError(400, "preferred_room_type is required");
    }
    const guestName = normaliseString(request?.guest_name);
    if (!guestName) {
      throw new HttpError(400, "guest_name is required");
    }

    const guestEmailRaw = normaliseString(request?.guest_email);
    const guestEmail = guestEmailRaw ? guestEmailRaw.toLowerCase() : null;
    const guestPhone = request?.guest_phone ? normaliseGuestPhone(request.guest_phone, "Phone") : null;

    const specialRequests =
      normaliseString(request?.special_requests ?? request?.specialRequests) ||
      null;

    const nights = Math.max(
      Math.ceil((checkOut.getTime() - checkIn.getTime()) / DAY_IN_MS),
      1,
    );

    const preferredCategories = sanitisePreferredCategories(
      request?.preferred_categories,
      preferredRoomType || null,
      roomsRequested,
    );

    // Booking source (OTA, and how it is paid) is recorded by staff only.
    let ota: { is_ota: true; ota_name: string; ota_payment_status: string } | null = null;
    if (staff && request?.is_ota === true) {
      const otaName = normaliseString(request.ota_name);
      if (!["OYO", "Others"].includes(otaName)) throw new HttpError(400, "Choose the OTA: OYO or Others.");
      const paymentStatus = normaliseString(request.ota_payment_status);
      if (!["PRE_PAID", "PARTIALLY_PAID", "PAY_AT_HOTEL"].includes(paymentStatus)) {
        throw new HttpError(400, "Choose the OTA payment status: Pre-Paid, Partially-Paid or Pay At Hotel.");
      }
      ota = { is_ota: true, ota_name: otaName, ota_payment_status: paymentStatus };
    }

    // An extra charge agreed up front (early check-in, late check-out, ...) goes on the bill like any other; staff only.
    const extraCharges: Array<Record<string, unknown>> = [];
    if (staff && request?.additional_charge !== undefined && request.additional_charge !== "" && request.additional_charge !== null) {
      const amount = Math.round(Number(request.additional_charge) * 100) / 100;
      const reason = normaliseString(request.additional_charge_reason).slice(0, 120);
      if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, "The additional charge must be greater than zero.");
      if (!reason) throw new HttpError(400, "Give a reason for the additional charge.");
      extraCharges.push({ id: randomUUID(), description: reason, amount, added_at: new Date() });
    }

    const now = new Date();
    const db = mongoConnection.getDb();
    const bookingsCollection = db.collection<BookingRecord>("bookings");

    const bookingCode = await ensureUniqueBookingCode(bookingsCollection);
    const checkinId = await ensureUniqueCheckinId(bookingsCollection);

    const bookingDoc: Omit<BookingRecord, "_id"> =
      {
        outlet_id: outletRef,
        guest_name: guestName,
        guest_email: guestEmail,
        guest_phone: guestPhone,
        check_in_date: checkIn,
        check_out_date: checkOut,
        number_of_guests: guestsCount,
        rooms_requested: roomsRequested,
        preferred_room_type: preferredRoomType || null,
        preferred_categories: preferredCategories,
        total_amount: Number(totalAmount.toFixed(2)),
        special_requests: specialRequests,
        ...(ota ?? { is_ota: false }),
        ...(extraCharges.length ? { extra_charges: extraCharges } : {}),
        booking_code: bookingCode,
        checkin_id: checkinId,
        // Set from the verified session, never from the request body.
        ...(userId ? { user_id: userId } : {}),
        // Bookings are confirmed on creation; there is no separate approval step.
        status: "CONFIRMED",
        nights,
        rooms_allocated: [],
        checkin_details: null,
        created_at: now,
        updated_at: now,
      };

    const insertResult = await bookingsCollection.insertOne(bookingDoc as any);
    const createdBooking = {
      ...bookingDoc,
      _id: insertResult.insertedId,
    };
    const response = normaliseBooking(createdBooking);

    return {
      booking: response,
    };
  }

  async manage(request: ManageBookingsRequest, user: AuthenticatedUser) {
    if (!user.roles.includes("admin") && !user.roles.includes("rooms")) {
      throw new HttpError(403, "Insufficient permissions to manage bookings");
    }

    const db = mongoConnection.getDb();
    const bookingsCollection = db.collection<BookingRecord>("bookings");
    const roomsCollection = db.collection<RoomRecord>("rooms_tables");
    const outletsCollection = db.collection<OutletRecord>("outlets");

    switch (request.action) {
      case "list": {
        const filter: Record<string, unknown> = {};
        if (!user.outlets.includes("all")) {
          filter.outlet_id = { $in: outletDirectory.idsOf(user.outlets) };
        }
        const bookings = await bookingsCollection
          .find(filter)
          .sort({ created_at: -1 })
          .toArray();

        // The list is polled every 10 seconds, so its lookups run together and each collection is read once:
        // the branches serve both the booking rows and the welcome texts, and room floors come with the rooms.
        const roomIdKeys = (ids: unknown[]) =>
          Array.from(new Set(ids.filter(Boolean).map((value) => String(value)))).flatMap((id) => [id, toObjectId(id)].filter(Boolean));
        const heldRoomIds = Array.from(new Set(bookings.flatMap((booking) => assignedRoomIds(booking))));
        const lookupRoomIds = roomIdKeys([...bookings.map((booking) => booking.room_id), ...heldRoomIds]);
        const [roomDocs, allOutlets] = await Promise.all([
          lookupRoomIds.length ? roomsCollection.find({ _id: { $in: lookupRoomIds } } as any).toArray() : Promise.resolve([] as any[]),
          outletsCollection.find({}).toArray(),
        ]);
        const roomsById = new Map<string, any>(roomDocs.map((doc: any) => [String(doc._id), doc]));
        const outletsById = new Map<string, any>(allOutlets.map((doc: any) => [String(doc._id), doc]));

        const enriched = bookings.map((booking) => ({
          ...normaliseBooking(booking, true),
          rooms_tables: serialiseEmbedded(roomsById.get(String(booking.room_id)) ?? null),
          outlets: serialiseEmbedded(outletsById.get(String(booking.outlet_id)) ?? null),
        }));

        // Wi-Fi and welcome text per branch, for the "send to guest" messages. Staff-only: never public.
        const welcome: Record<string, Record<string, unknown>> = {};
        const templateVariables = await configService.getTemplateVariables();
        for (const outlet of allOutlets) {
          const key = normaliseString((outlet as any).location_key);
          if (!key) continue;
          welcome[key] = {
            name: normaliseString((outlet as any).name) || key,
            wifi_name: normaliseString((outlet as any).wifi_name),
            wifi_password: normaliseString((outlet as any).wifi_password),
            wifi_floors: Array.isArray((outlet as any).wifi_floors) ? (outlet as any).wifi_floors : [],
            welcome_message: normaliseString((outlet as any).welcome_message),
            whatsapp_template: normaliseString((outlet as any).whatsapp_template),
            ...resolveStayTimes(outlet as Record<string, unknown>),
            message_checkin_time: messageCheckinTime(outlet as Record<string, unknown>),
            variables: variablesForOutlet(templateVariables, key),
          };
        }

        // Floor of every room a booking holds, so the message can pick that floor's Wi-Fi.
        const room_levels: Record<string, string> = {};
        for (const id of heldRoomIds) room_levels[String(id)] = normaliseString(roomsById.get(String(id))?.level);

        return { bookings: enriched, welcome, room_levels };
      }

      // Undoes a reservation that was only just made and has not been touched since, so "back" from check-in leaves nothing behind.
      case "discard_new": {
        const filter = { _id: resolveDocumentId(request.id, "Invalid booking id") };
        const current = await bookingsCollection.findOne(filter);
        if (!current) return { success: true };
        assertOutlet(user, current.outlet_id);
        const created = current.created_at ? new Date(current.created_at as any).getTime() : 0;
        const untouched =
          ["CONFIRMED", "PENDING"].includes(String(current.status).toUpperCase()) &&
          !current.checkin_details &&
          Date.now() - created < 2 * 60 * 60 * 1000 &&
          (await db.collection("orders").countDocuments({ booking_id: current._id })) === 0;
        if (!untouched) throw new HttpError(409, "This reservation already has check-in details or orders, so it can't be undone. Edit it from the bookings list instead.");
        await bookingsCollection.deleteOne(filter);
        return { success: true };
      }

      case "update_status": {
        if (!request.id || !request.status) {
          throw new HttpError(400, "id and status are required");
        }

        const nextStatus = String(request.status).toUpperCase();
        if (!["CONFIRMED", "CHECKED_IN", "CANCELLED"].includes(nextStatus)) {
          // Check-out records the payment and finalises the bill, so it only happens through the checkout form.
          throw new HttpError(400, nextStatus === "CHECKED_OUT" ? "Use Check out to finish a stay." : "Invalid status");
        }
        const current = await bookingsCollection.findOne({ _id: resolveDocumentId(request.id, "Invalid booking id") });
        if (!current) throw new HttpError(404, "Booking not found");
        assertOutlet(user, current.outlet_id);
        if (String(current.status).toUpperCase() === "CHECKED_OUT") {
          throw new HttpError(409, "A checked-out booking cannot be changed.");
        }
        if (nextStatus === "CHECKED_IN" && String(current.status).toUpperCase() !== "CHECKED_IN") await assertWithinStay(current);

        const patch: Record<string, unknown> = {
          status: nextStatus,
          updated_at: new Date(),
        };
        if (nextStatus === "CHECKED_IN") patch.checked_in_at = new Date();

        const filter = {
          _id: resolveDocumentId(request.id, "Invalid booking id"),
        };
        await bookingsCollection.updateOne(filter, { $set: patch });

        const updated = await bookingsCollection.findOne(filter);
        if (!updated) {
          throw new HttpError(404, "Booking not found");
        }

        const room = updated.room_id
          ? await roomsCollection.findOne({
              _id: resolveDocumentId(updated.room_id, "Invalid room id"),
            })
          : null;
        const outlet = updated.outlet_id
          ? await outletsCollection.findOne({
              _id: resolveDocumentId(updated.outlet_id, "Invalid outlet id"),
            })
          : null;

        const normalised = normaliseBooking(updated, true);

        return {
          booking: {
            ...normalised,
            rooms_tables: serialiseEmbedded(room),
            outlets: serialiseEmbedded(outlet),
          },
        };
      }

      case "extension_options":
        return stayExtension.options(db, user, request);

      case "extend_stay":
      case "update_stay_rate":
      case "split_stay_lines": {
        const changed =
          request.action === "extend_stay"
            ? await stayExtension.extend(db, user, request)
            : request.action === "update_stay_rate"
              ? await stayExtension.updateRate(db, user, request)
              : await stayExtension.splitIntoLines(db, user, request);
        const room = changed?.room_id
          ? await roomsCollection.findOne({ _id: resolveDocumentId(changed.room_id, "Invalid room id") })
          : null;
        return {
          booking: {
            ...normaliseBooking(changed, true),
            rooms_tables: serialiseEmbedded(room),
            outlets: null,
          },
        };
      }

      case "add_extra_charge":
      case "remove_extra_charge": {
        if (!request.id) throw new HttpError(400, "id is required");
        const filter = { _id: resolveDocumentId(request.id, "Invalid booking id") };
        const target = await bookingsCollection.findOne(filter);
        if (!target) throw new HttpError(404, "Booking not found");
        assertOutlet(user, target.outlet_id);
        // Extra charges join the bill before check-out; once the bill is closed it cannot change.
        if (["CHECKED_OUT", "CANCELLED"].includes(String(target.status).toUpperCase())) {
          throw new HttpError(409, "Extra charges can only be changed before check-out.");
        }
        const now = new Date();
        if (request.action === "add_extra_charge") {
          const description = normaliseString(request.description).slice(0, 120);
          const amount = Math.round(Number(request.amount) * 100) / 100;
          if (!description) throw new HttpError(400, "Describe the charge, for example Broken glass.");
          if (!Number.isFinite(amount) || amount <= 0) throw new HttpError(400, "Enter an amount greater than zero.");
          await bookingsCollection.updateOne(filter, {
            $push: { extra_charges: { id: randomUUID(), description, amount, added_at: now, added_by: whoRef({ id: user.id ?? "unknown", name: user.name ?? "Staff" }) } },
            $set: { updated_at: now },
          } as any);
        } else {
          const chargeId = normaliseString(request.chargeId);
          if (!chargeId) throw new HttpError(400, "chargeId is required");
          await bookingsCollection.updateOne(filter, { $pull: { extra_charges: { id: chargeId } }, $set: { updated_at: now } } as any);
        }
        return { booking: normaliseBooking(await bookingsCollection.findOne(filter), true) };
      }

      case "update_amount": {
        if (!request.id) {
          throw new HttpError(400, "id is required");
        }

        // Prices are an administrator's call.
        assertAdmin(user, "change the room charges");
        const totalAmount = Number(request.totalAmount ?? NaN);
        if (!Number.isFinite(totalAmount) || totalAmount < 0) {
          throw new HttpError(400, "totalAmount must be a positive number");
        }
        const target = await bookingsCollection.findOne({ _id: resolveDocumentId(request.id, "Invalid booking id") });
        if (!target) throw new HttpError(404, "Booking not found");
        assertOutlet(user, target.outlet_id);
        if (staySegments(target).length > 0) {
          throw new HttpError(409, "This stay has a rate on each room line. Change the rate on the room line instead.");
        }

        const filter = {
          _id: resolveDocumentId(request.id, "Invalid booking id"),
        };
        const patch: Record<string, unknown> = {
          total_amount: Number(totalAmount.toFixed(2)),
          room_total: Number(totalAmount.toFixed(2)),
          updated_at: new Date(),
        };

        const result = await bookingsCollection.updateOne(filter, {
          $set: patch,
        });
        if (!result.matchedCount) {
          throw new HttpError(404, "Booking not found");
        }

        const updated = await bookingsCollection.findOne(filter);
        if (!updated) {
          throw new HttpError(404, "Booking not found");
        }

        const room = updated.room_id
          ? await roomsCollection.findOne({
              _id: resolveDocumentId(updated.room_id, "Invalid room id"),
            })
          : null;
        const outlet = updated.outlet_id
          ? await outletsCollection.findOne({
              _id: resolveDocumentId(updated.outlet_id, "Invalid outlet id"),
            })
          : null;

        const normalised = normaliseBooking(updated, true);

        return {
          booking: {
            ...normalised,
            rooms_tables: serialiseEmbedded(room),
            outlets: serialiseEmbedded(outlet),
          },
        };
      }

      default:
        throw new HttpError(400, "Invalid action");
    }
  }

  async checkin(
    request: CheckinRequest,
    user: AuthenticatedUser | null,
    /** Signed-in guest on the public route. Lets the booking's owner skip the last-name check. */
    account?: { id: string; email?: string } | null,
  ) {
    const roles = Array.isArray(user?.roles) ? (user?.roles as string[]) : [];
    const isPrivileged = roles.includes("admin") || roles.includes("rooms");
    const action = request?.action;

    if (!action) {
      throw new HttpError(400, "action is required");
    }

    if (!isPrivileged && action !== "lookup" && action !== "submit") {
      throw new HttpError(403, "Insufficient permissions to manage check-ins");
    }

    const db = mongoConnection.getDb();
    const bookingsCollection = db.collection<BookingRecord>("bookings");
    const roomsCollection = db.collection<RoomRecord>("rooms_tables");

    if (action === "admin-fetch") {
      const bookingId = request.bookingId;
      if (!bookingId) {
        throw new HttpError(400, "bookingId is required");
      }

      const bookingObjectId = ensureObjectId(bookingId, "Invalid booking id");

      const booking = await bookingsCollection.findOne({
        _id: bookingObjectId,
      });

      if (!booking) {
        throw new HttpError(404, "Booking not found");
      }
      if (user) assertOutlet(user, booking.outlet_id);

      const availableRooms = await computeAvailableRooms(db, booking);

      return {
        booking: serialiseBookingDetailed(booking, true),
        checkinDetails: await hydrateCheckinDetails(booking.checkin_details ?? null),
        availableRooms,
      };
    }

    if (action === "submit") {
      const bookingIdRaw = request.bookingId;
      const bookingCode = normaliseString(request.bookingCode).toUpperCase();
      const checkinData = (request.checkinData ?? {}) as Record<
        string,
        unknown
      >;
      const markAsCheckedIn = Boolean(request.markAsCheckedIn);

      if (!isPrivileged) {
        if (markAsCheckedIn) {
          throw new HttpError(
            403,
            "Guests cannot complete the check-in themselves.",
          );
        }
      }

      if (!bookingIdRaw || !bookingCode) {
        throw new HttpError(400, "bookingId and bookingCode are required");
      }

      const bookingObjectId = ensureObjectId(
        bookingIdRaw,
        "Invalid booking id",
      );

      const bookingFilter: import("mongodb").Filter<BookingRecord> = {
        _id: bookingObjectId,
        booking_code: bookingCode,
      };

      const booking = await bookingsCollection.findOne(bookingFilter);
      if (!booking) {
        throw new HttpError(
          404,
          "Unable to locate the booking. Please refresh and try again.",
        );
      }

      if (isPrivileged && user) assertOutlet(user, booking.outlet_id);

      const bookingStatus = withoutPending(booking.status);
      const isBookingReady =
        bookingStatus === "CONFIRMED" || bookingStatus === "CHECKED_IN";
      if (!isPrivileged && !isBookingReady) {
        throw new HttpError(
          409,
          "Booking not yet confirmed. Please reach out to the front desk for help.",
        );
      }

      if (!isPrivileged && isCheckinLocked(booking)) {
        throw new HttpError(
          403,
          "You are checked in and your room is assigned, so these details are locked. Please ask the front desk if anything needs to change.",
        );
      }

      const previousDetails = (booking.checkin_details ?? {}) as Record<
        string,
        any
      >;
      const previousGuests = Array.isArray(previousDetails.guests)
        ? previousDetails.guests
        : [];
      const incomingGuests = Array.isArray(checkinData.guests)
        ? checkinData.guests
        : [];

      if (!incomingGuests.length) {
        throw new HttpError(
          400,
          "At least one guest is required for check-in.",
        );
      }

      // Only the people who actually arrive are recorded: a booking for three can check in one guest. A guest
      // cannot add more people than were booked; reception may.
      const requiredGuests = Math.max(Math.floor(Number(booking.number_of_guests)) || 0, 1);
      if (!isPrivileged && incomingGuests.length > requiredGuests) {
        throw new HttpError(
          400,
          `This booking is for ${requiredGuests} guest${requiredGuests === 1 ? "" : "s"}. Please provide details for at most ${requiredGuests}.`,
        );
      }

      // Reception's own requirements come from Settings; guests checking in online always give everything.
      const documentTypes = await configService.getDocumentTypes();
      const rules = isPrivileged ? await configService.getCheckinRules(outletKeyOf(booking.outlet_id)) : DEFAULT_CHECKIN_RULES;
      const mustHave = (required: boolean) => !isPrivileged || required;

      // Screens only hold the small WebP display copy of an image (ID photo or signature).
      // When one comes back unchanged (guest reordered, or the signed-in guest's saved ID
      // or signature reused), recognise it and keep/copy the stored original instead of
      // letting the display copy become the original.
      const displayCopies = new Map<string, { ref?: StoredFile; copyDataUrl?: string }>();
      const incomingWebp = incomingGuests.some((guest: any) =>
        [guest?.documentImageDataUrl, guest?.documentImage, guest?.document_image?.data_url,
         guest?.signatureDataUrl, guest?.signature_image?.data_url,
         ...(Array.isArray(guest?.documentExtraImages) ? guest.documentExtraImages.map((image: any) => image?.dataUrl ?? image?.data_url) : [])]
          .some((value: unknown) => typeof value === "string" && value.startsWith("data:image/webp;base64,")))
        || [checkinData.digitalSignature, checkinData.signatureDataUrl]
          .some((value: unknown) => typeof value === "string" && value.startsWith("data:image/webp;base64,"));
      if (incomingWebp) {
        for (const previous of previousGuests) {
          const files = [previous?.document_image, previous?.signature_image, ...(Array.isArray(previous?.document_images) ? previous.document_images : [])];
          for (const file of files) {
            if (!file || (!file.key && !file.data_url)) continue;
            for (const hash of await displayCopyHashes(file)) displayCopies.set(hash, { ref: file });
          }
        }
        const bookingSignature = previousDetails.signature as StoredFile | undefined;
        if (bookingSignature && (bookingSignature.key || bookingSignature.data_url)) {
          for (const hash of await displayCopyHashes(bookingSignature)) displayCopies.set(hash, { ref: bookingSignature });
        }
        if (account?.id) {
          const saved = (await db.collection("portal_users").findOne(
            { _id: toObjectId(account.id) as any },
            { projection: { "saved_id.document_image_key": 1, "saved_id.document_image": 1 } },
          ))?.saved_id;
          const savedFiles: StoredFile[] = [
            saved?.document_image_key ? { key: saved.document_image_key } : saved?.document_image ? { data_url: unseal(saved.document_image) ?? undefined } : null,
            saved?.signature_key ? { key: saved.signature_key } : saved?.signature ? { data_url: unseal(saved.signature) ?? undefined } : null,
          ].filter(Boolean) as StoredFile[];
          for (const savedFile of savedFiles) {
            const original = await storedFileBytes(savedFile);
            if (original) {
              const copyDataUrl = `data:${original.contentType};base64,${original.bytes.toString("base64")}`;
              for (const hash of await displayCopyHashes(savedFile)) displayCopies.set(hash, { copyDataUrl });
            }
          }
        }
      }
      const recognisedDisplayCopy = (dataUrl: string | null) => {
        const hash = dataUrl ? imageDataUrlHash(dataUrl) : null;
        return hash ? displayCopies.get(hash) : undefined;
      };

      const mappedGuests = incomingGuests.map(
        (guest: any, index: number) => {
          const existingGuest = previousGuests[index] ?? null;
          const fullName = normaliseString(guest?.fullName ?? guest?.name);
          const documentType = normaliseString(
            guest?.documentType ?? guest?.idType,
          );
          const documentNumber = normaliseString(
            guest?.documentNumber ?? guest?.idNumber,
          );

          if (!fullName) {
            throw new HttpError(400, `Guest ${index + 1}: name is required.`);
          }
          if (!documentType && !isPrivileged) {
            throw new HttpError(
              400,
              `Guest ${index + 1}: document type is required.`,
            );
          }
          // Reception may check a guest in without a document number; guests checking in online still give one.
          if (!documentNumber && mustHave(rules.document_number)) {
            throw new HttpError(
              400,
              `Guest ${index + 1}: document number is required.`,
            );
          }

          const incomingImage = sanitiseDataUrl(
            guest?.documentImageDataUrl ??
              guest?.documentImage ??
              guest?.document_image?.data_url,
          );

          const recognisedFront = recognisedDisplayCopy(incomingImage);
          const imagePayload = recognisedFront?.ref
            ? recognisedFront.ref
            : incomingImage
              ? {
                  data_url: recognisedFront?.copyDataUrl ?? incomingImage,
                  file_name: normaliseString(
                    guest?.documentImageName ?? guest?.document_image?.file_name,
                  ),
                  mime_type: recognisedFront?.copyDataUrl
                    ? undefined
                    : normaliseString(
                        guest?.documentImageType ?? guest?.document_image?.mime_type,
                      ),
                  uploaded_at: new Date().toISOString(),
                }
              : (existingGuest?.document_image ?? null);

          // A document can have more photos than the front (the back of a card). Slot 0 is the one above; the others
          // arrive as documentExtraImages[i - 1] and, when not sent, are kept from what is already saved.
          const photoSpecs = photoSpecsFor(documentTypes, documentType);
          const photoCount = photoSpecs.length;
          const extraIncoming: unknown[] = Array.isArray(guest?.documentExtraImages) ? guest.documentExtraImages : [];
          const previousImages: any[] = Array.isArray(existingGuest?.document_images) ? existingGuest.document_images : [];
          const documentImages: any[] = [imagePayload];
          for (let side = 1; side < photoCount; side += 1) {
            const sent = (extraIncoming[side - 1] ?? null) as Record<string, unknown> | null;
            const sentUrl = sent ? sanitiseDataUrl(sent.dataUrl ?? sent.data_url) : null;
            const recognisedSide = recognisedDisplayCopy(sentUrl);
            documentImages.push(
              recognisedSide?.ref
                ? recognisedSide.ref
                : sentUrl
                  ? { data_url: recognisedSide?.copyDataUrl ?? sentUrl, file_name: normaliseString(sent?.name), mime_type: recognisedSide?.copyDataUrl ? undefined : normaliseString(sent?.type), uploaded_at: new Date().toISOString() }
                  : (previousImages[side] ?? null),
            );
          }

          // Photos marked optional in Settings may be left out; the rest are needed when the rules ask for a photo.
          const requiredCount = photoSpecs.filter((spec) => !spec.optional).length;
          if (mustHave(rules.document_photo) && photoSpecs.some((spec, side) => !spec.optional && !documentImages[side])) {
            throw new HttpError(
              400,
              requiredCount > 1
                ? `Guest ${index + 1}: add all ${requiredCount} required photos of the identity document.`
                : `Guest ${index + 1}: identity document image is required.`,
            );
          }

          const incomingSignature = sanitiseDataUrl(
            guest?.signatureDataUrl ?? guest?.signature_image?.data_url,
          );
          const recognisedSignature = recognisedDisplayCopy(incomingSignature);
          const signaturePayload = recognisedSignature?.ref
            ? recognisedSignature.ref
            : incomingSignature
              ? {
                  data_url: recognisedSignature?.copyDataUrl ?? incomingSignature,
                  file_name: normaliseString(
                    guest?.signatureFileName ?? guest?.signature_image?.file_name,
                  ),
                  mime_type: recognisedSignature?.copyDataUrl
                    ? undefined
                    : normaliseString(
                        guest?.signatureFileType ?? guest?.signature_image?.mime_type,
                      ),
                  uploaded_at: new Date().toISOString(),
                }
              : (existingGuest?.signature_image ?? null);

          if (!isPrivileged && !signaturePayload) {
            throw new HttpError(
              400,
              `Guest ${index + 1}: a signature is required.`,
            );
          }

          // Optional. Left out of the request means "keep what is saved"; an empty value clears it.
          const phone =
            guest && ("phone" in guest || "phoneNumber" in guest)
              ? normaliseGuestPhone(guest.phone ?? guest.phoneNumber, `Guest ${index + 1}`)
              : (existingGuest?.phone ?? null);

          // Register details (age, nationality, permanent address). Left out of the request means "keep what is saved".
          const hasKey = (...keys: string[]) => Boolean(guest) && keys.some((key) => key in guest);
          let age: number | null = existingGuest?.age ?? null;
          if (hasKey("age")) {
            const rawAge = normaliseString(guest.age);
            if (!rawAge) age = null;
            else {
              const parsed = Number(rawAge);
              if (!Number.isInteger(parsed) || parsed < 0 || parsed > 120) {
                throw new HttpError(400, `Guest ${index + 1}: enter a valid age between 0 and 120.`);
              }
              age = parsed;
            }
          }
          const nationality = hasKey("nationality") ? normaliseString(guest.nationality).slice(0, 60) || null : (existingGuest?.nationality ?? null);
          const permanentAddress = hasKey("permanentAddress", "permanent_address")
            ? normaliseString(guest.permanentAddress ?? guest.permanent_address).slice(0, 300) || null
            : (existingGuest?.permanent_address ?? null);

          return {
            full_name: fullName,
            age,
            nationality,
            permanent_address: permanentAddress,
            phone,
            document_type: documentType,
            document_number: documentNumber,
            document_image: imagePayload,
            document_images: documentImages,
            signature_image: signaturePayload,
          };
        },
      );

      // A guest re-submitting must not erase guests reception added beyond the booked count.
      const sanitisedGuests = isPrivileged
        ? mappedGuests
        : [...mappedGuests, ...previousGuests.slice(requiredGuests)];

      if (markAsCheckedIn) {
        if (sanitisedGuests.length < 1) {
          throw new HttpError(400, "Add at least one guest before checking in.");
        }
        sanitisedGuests.forEach((guest, index) => {
          const specs = photoSpecsFor(documentTypes, guest.document_type);
          if (mustHave(rules.document_photo) && specs.some((spec, side) => !spec.optional && !(guest.document_images ?? [])[side])) {
            throw new HttpError(400, `Guest ${index + 1}: attach every photo of the identity document before check-in.`);
          }
          if (!guest.signature_image && mustHave(rules.signature)) {
            throw new HttpError(400, `Guest ${index + 1}: a signature is required before check-in.`);
          }
        });
      }

      const expectedArrivalRaw = normaliseString(
        checkinData.expectedArrivalTime,
      );
      const needsAssistance = Boolean(checkinData.needsSpecialAssistance);
      const specialAssistance = needsAssistance
        ? normaliseString(checkinData.specialAssistanceDetails)
        : "";
      const otherRequests = normaliseString(checkinData.otherRequests);
      // Where the guest is coming from and why they are staying. Left out of the request means "keep what is saved".
      const stayText = (camel: string, snake: string, max: number): string | null =>
        camel in checkinData || snake in checkinData
          ? normaliseString(checkinData[camel] ?? checkinData[snake]).slice(0, max) || null
          : ((previousDetails[snake] as string | null | undefined) ?? null);
      const arrivingFrom = stayText("arrivingFrom", "arriving_from", 150);
      const reasonForStay = stayText("reasonForStay", "reason_for_stay", 150);

      // Reception may correct how many rooms and guests are actually arriving (the guest may have booked online).
      const countInput = (value: unknown): number | null => {
        if (!isPrivileged || value === undefined || value === null || value === "") return null;
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) throw new HttpError(400, "Rooms and guests must be whole numbers from 1 to 50.");
        return parsed;
      };
      const newRoomsRequested = countInput(checkinData.roomsRequested);
      const newGuestCount = countInput(checkinData.guestsCount);

      let assignedRooms: Array<{
        id: string;
        code?: string | null;
        type?: string | null;
        room_type?: string | null;
        assigned_at?: string | null;
      }> = [];

      const availabilitySnapshot = await computeAvailableRooms(db, booking);

      const assignedRoomIdsInput = Array.isArray(checkinData.assignedRoomIds)
        ? checkinData.assignedRoomIds
        : checkinData.assignedRoomId
          ? [checkinData.assignedRoomId]
          : null;

      const nowIso = new Date().toISOString();

      if (
        !isPrivileged &&
        assignedRoomIdsInput !== null &&
        assignedRoomIdsInput.length > 0
      ) {
        throw new HttpError(403, "Guests cannot assign rooms during check-in.");
      }

      if (assignedRoomIdsInput !== null) {
        const normalisedIds = assignedRoomIdsInput
          .map((value: unknown) => normaliseId(value))
          .filter((value): value is string => Boolean(value));

        // Reception may assign only as many rooms as were reserved, unless Settings lifts the limit for the branch.
        const roomsBooked = newRoomsRequested ?? Math.max(Math.floor(Number(booking.rooms_requested)) || 1, 1);
        if (isPrivileged && rules.limit_rooms && new Set(normalisedIds).size > roomsBooked) {
          throw new HttpError(400, `This reservation is for ${roomsBooked} room${roomsBooked === 1 ? "" : "s"}. Assign no more than that, or turn off the room limit in Settings.`);
        }

        assignedRooms = await Promise.all(
          normalisedIds.map(async (roomId) => {
            const snapshotRoom = availabilitySnapshot.find(
              (room) => room.id === roomId,
            );
            if (snapshotRoom) {
              if (
                snapshotRoom.isOccupiedByAnother &&
                !snapshotRoom.isAssignedToBooking
              ) {
                throw new HttpError(
                  400,
                  "One of the selected rooms is no longer available. Please refresh.",
                );
              }
              const snapshotType =
                snapshotRoom.room_type ?? snapshotRoom.type ?? null;
              return {
                id: roomId,
                code: snapshotRoom.code ?? null,
                type: snapshotType,
                room_type: snapshotType,
                assigned_at: nowIso,
              };
            }

            const raw = await roomsCollection.findOne({
              _id: ensureObjectId(roomId, "Invalid room id"),
            });
            if (!raw) {
              throw new HttpError(
                400,
                "Selected room could not be found. Please refresh the page.",
              );
            }
            const fallbackType =
              normaliseString(raw.room_type ?? raw.type) || null;
            return {
              id: roomId,
              code: normaliseString(raw.code) || null,
              type: fallbackType,
              room_type: fallbackType,
              assigned_at: nowIso,
            };
          }),
        );
      } else {
        const previousAssigned = Array.isArray(previousDetails.assigned_rooms)
          ? previousDetails.assigned_rooms
          : [];
        assignedRooms = previousAssigned
          .map((room: any) => ({
            id: normaliseId(room?.id ?? room?.room_id) ?? "",
            code: room?.code ?? null,
            type: room?.type ?? room?.room_type ?? null,
            room_type: room?.room_type ?? room?.type ?? null,
            assigned_at: room?.assigned_at ?? null,
          }))
          .filter((room) => room.id);
      }

      if (markAsCheckedIn) await assertWithinStay(booking);

      if (markAsCheckedIn && mustHave(rules.room) && assignedRooms.length === 0) {
        throw new HttpError(
          400,
          "Assign at least one room before marking the booking as checked in.",
        );
      }

      // Images go to R2 (Bookings/<day>/<booking id>/); Mongo keeps only their keys.
      const storedGuests = await Promise.all(
        sanitisedGuests.map(async (guest: any, index: number) => {
          const stem = documentFileStem(guest.document_type, index);
          const first = await persistBookingFile(booking, stem, guest.document_image, { document: true });
          // The first photo is stored once and shared by document_image and document_images[0]; the others get their own files (…-2, …-3).
          const others = await Promise.all(
            (guest.document_images ?? []).slice(1).map((image: any, side: number) => persistBookingFile(booking, `${stem}-${side + 2}`, image, { document: true })),
          );
          return {
            ...guest,
            document_image: first,
            document_images: [first, ...others],
            signature_image: await persistBookingFile(booking, signatureFileStem(index), guest.signature_image),
          };
        }),
      );

      const signatureRaw = sanitiseDataUrl(
        checkinData.digitalSignature ?? checkinData.signatureDataUrl,
      );
      const recognisedBookingSignature = recognisedDisplayCopy(signatureRaw);
      const signaturePayload = await persistBookingFile(
        booking,
        signatureFileStem("booking"),
        recognisedBookingSignature?.ref
          ? recognisedBookingSignature.ref
          : signatureRaw
            ? {
                data_url: recognisedBookingSignature?.copyDataUrl ?? signatureRaw,
                file_name: normaliseString(checkinData.digitalSignatureName),
                mime_type: recognisedBookingSignature?.copyDataUrl ? undefined : normaliseString(checkinData.digitalSignatureType),
                uploaded_at: nowIso,
              }
            : ((previousDetails.signature as Record<string, any>) ?? null),
      );
      // Older screens read one booking-level signature; keep it in step with the first guest's.
      const primarySignature = storedGuests[0]?.signature_image ?? signaturePayload;

      const previousStatus =
        typeof previousDetails.status === "string"
          ? previousDetails.status
          : null;
      const derivedStatus = markAsCheckedIn
        ? "COMPLETED"
        : previousStatus && previousStatus.length > 0
          ? previousStatus
          : "IN_PROGRESS";

      // The staff member who checks the guest in signs for the hotel: their saved signature is stamped on the record,
      // when they complete the check-in or when no one has signed yet.
      let staffSignature = (previousDetails.staff_signature as Record<string, unknown> | undefined) ?? null;
      if (isPrivileged && user && (markAsCheckedIn || !staffSignature)) {
        const mine = await signatureOf(user.id);
        if (mine) staffSignature = { name: user.name, staff_id: user.id, data_url: mine, signed_at: nowIso };
      }

      const nextCheckinDetails: Record<string, unknown> = {
        status: derivedStatus,
        submitted_at: previousDetails.submitted_at ?? nowIso,
        last_updated_at: nowIso,
        expected_arrival_time: expectedArrivalRaw || null,
        needs_special_assistance: needsAssistance,
        special_assistance_details: needsAssistance
          ? specialAssistance || null
          : null,
        other_requests: otherRequests || null,
        arriving_from: arrivingFrom,
        reason_for_stay: reasonForStay,
        ...(staffSignature ? { staff_signature: staffSignature } : {}),
        guests: storedGuests,
        signature: primarySignature,
      };

      if (assignedRooms.length > 0) {
        nextCheckinDetails.assigned_rooms = assignedRooms;
        nextCheckinDetails.assigned_room = assignedRooms[0];
      } else {
        nextCheckinDetails.assigned_rooms = [];
        nextCheckinDetails.assigned_room = null;
      }

      const existingPricingLines = Array.isArray(booking.rooms_allocated)
        ? booking.rooms_allocated
        : [];
      let nextRoomsAllocated: any[] | null = null;

      // Someone must be reachable: a phone number or an email, from the booking, the contact entered now, or any
      // guest's own number. Reception completing a check-in and guests submitting online both need it.
      const contactInput = (checkinData.contact ?? {}) as Record<string, unknown>;
      const contactPhone = contactInput.phone !== undefined ? normaliseGuestPhone(contactInput.phone, "Contact") : null;
      const contactEmailRaw = contactInput.email !== undefined ? normaliseString(contactInput.email).toLowerCase() : "";
      if (contactEmailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmailRaw)) {
        throw new HttpError(400, "Contact: enter a valid email address, or leave it blank.");
      }
      const reachablePhone = contactInput.phone !== undefined ? contactPhone : normaliseString(booking.guest_phone) || null;
      const reachableEmail = contactInput.email !== undefined ? contactEmailRaw : normaliseString(booking.guest_email);
      const guestHasPhone = sanitisedGuests.some((guest: any) => Boolean(guest.phone));
      if (markAsCheckedIn || !isPrivileged) {
        if (!isPrivileged) {
          // Guests checking in online: any one way to reach them will do.
          if (!reachablePhone && !reachableEmail && !guestHasPhone) {
            throw new HttpError(400, "Add a phone number or an email for the guest before checking in.");
          }
        } else {
          if (rules.contact_phone && !reachablePhone && !guestHasPhone) throw new HttpError(400, "Add a phone number for the guest before checking in.");
          if (rules.contact_email && !reachableEmail) throw new HttpError(400, "Add an email address for the guest before checking in.");
          if (rules.contact_either && !reachablePhone && !guestHasPhone && !reachableEmail) {
            throw new HttpError(400, "Add a phone number or an email address for the guest before checking in.");
          }
        }
      }

      const updateDoc: Record<string, unknown> = {
        checkin_details: nextCheckinDetails,
        updated_at: new Date(nowIso),
      };

      if (newRoomsRequested !== null && newRoomsRequested !== Number(booking.rooms_requested)) {
        updateDoc.rooms_requested = newRoomsRequested;
        // One requested type: its count follows. With several types there is no way to tell which one changed.
        const categories = Object.keys((booking.preferred_categories as Record<string, unknown> | null) ?? {});
        if (categories.length === 1) updateDoc.preferred_categories = { [categories[0]]: newRoomsRequested };
      }
      if (newGuestCount !== null && newGuestCount !== Number(booking.number_of_guests)) updateDoc.number_of_guests = newGuestCount;

      if (assignedRooms.length > 0) {
        updateDoc.room_id = assignedRooms[0].id;

        // Exactly the rooms chosen now. Merging with the previous room_ids is what kept an un-ticked room
        // attached to the booking.
        updateDoc.room_ids = assignedRooms.map((room) => room.id).filter(Boolean);

        const mergedLines: any[] = [];
        const loopMax = Math.max(
          existingPricingLines.length,
          assignedRooms.length,
        );
        for (let index = 0; index < loopMax; index += 1) {
          const source = existingPricingLines[index] ?? {};
          const assignedRoom = assignedRooms[index] ?? null;
          if (assignedRoom) {
            const resolvedType =
              assignedRoom.type ?? source.type ?? source.room_type ?? null;
            mergedLines.push({
              ...source,
              room_id: assignedRoom.id,
              code: assignedRoom.code ?? source.code ?? null,
              type: resolvedType ?? source.type ?? null,
              room_type:
                resolvedType ?? source.room_type ?? source.type ?? null,
              assigned_at:
                assignedRoom.assigned_at ?? source.assigned_at ?? nowIso,
            });
          } else {
            mergedLines.push({
              ...source,
              room_id: null,
              code: null,
              type: source.type ?? source.room_type ?? null,
              room_type: source.room_type ?? source.type ?? null,
              assigned_at: null,
            });
          }
        }
        nextRoomsAllocated = mergedLines;
      } else {
        updateDoc.room_id = null;
        updateDoc.room_ids = [];
        if (existingPricingLines.length > 0) {
          nextRoomsAllocated = existingPricingLines.map((line: any) => ({
            ...line,
            room_id: null,
            assigned_at: null,
          }));
        }
      }

      if (markAsCheckedIn) {
        updateDoc.status = "CHECKED_IN";
        updateDoc.checked_in_at = new Date(nowIso);
      }

      if (nextRoomsAllocated) {
        updateDoc.rooms_allocated = nextRoomsAllocated;
      }

      // An extended stay is billed by room line: changing its rooms here must change those lines too, or a room
      // that was left would stay charged and held, and one that was added would never be billed.
      if (isPrivileged) {
        if (contactInput.phone !== undefined) updateDoc.guest_phone = contactPhone;
        if (contactInput.email !== undefined) updateDoc.guest_email = contactEmailRaw || null;
      }

      if (isPrivileged && assignedRoomIdsInput !== null && staySegments(booking).length > 0) {
        const reconciled = await reconcileSegments(db, booking, assignedRooms.map((room) => room.id));
        if (reconciled) {
          updateDoc.stay_segments = reconciled.segments;
          updateDoc.total_amount = reconciled.total;
          updateDoc.room_total = reconciled.total;
        }
      }

      await bookingsCollection.updateOne(bookingFilter, { $set: storeBookingRefs(updateDoc) });

      // A removed guest's (or replaced photo's) identity document must not linger in the
      // bucket: delete every previous document file the saved record no longer references,
      // WebP display copies included. Keys are per-booking, so nothing else can share them.
      const referencedKeys = new Set<string>();
      for (const guest of (nextCheckinDetails.guests as any[]) ?? []) {
        for (const file of [guest?.document_image, ...(Array.isArray(guest?.document_images) ? guest.document_images : [])]) {
          if (file?.key) referencedKeys.add(file.key);
        }
      }
      for (const previous of previousGuests) {
        for (const file of [previous?.document_image, ...(Array.isArray(previous?.document_images) ? previous.document_images : [])]) {
          if (file?.key && !referencedKeys.has(file.key)) await removeStoredFile(file.key);
        }
      }

      const updatedBooking = await bookingsCollection.findOne(bookingFilter);
      const refreshedAvailability = await computeAvailableRooms(
        db,
        updatedBooking ?? booking,
      );

      const responseBooking = serialiseBookingDetailed(
        updatedBooking ?? booking,
        isPrivileged,
      );
      const responseDetails = await hydrateCheckinDetails(
        (updatedBooking ?? booking)?.checkin_details ?? nextCheckinDetails,
      );

      return {
        booking: responseBooking,
        checkinDetails: responseDetails,
        availableRooms: refreshedAvailability,
      };
    }

    if (action === "change-room") {
      const bookingObjectId = ensureObjectId(request.bookingId, "Invalid booking id");
      const booking = await bookingsCollection.findOne({ _id: bookingObjectId });
      if (!booking) throw new HttpError(404, "Booking not found");
      if (user) assertOutlet(user, booking.outlet_id);
      if (withoutPending(booking.status) !== "CHECKED_IN") throw new HttpError(409, "Rooms can only be changed for a guest who is checked in.");

      const reason = normaliseString(request.reason).slice(0, 300);
      if (!reason) throw new HttpError(400, "Give a reason for the room change.");
      const ids = Array.from(new Set((Array.isArray(request.roomIds) ? request.roomIds : []).map((value) => normaliseId(value)).filter((value): value is string => Boolean(value))));
      if (ids.length === 0) throw new HttpError(400, "Select at least one room.");

      const rules = await configService.getCheckinRules(outletKeyOf(booking.outlet_id));
      const roomsBooked = Math.max(Math.floor(Number(booking.rooms_requested)) || 1, 1);
      if (rules.limit_rooms && ids.length > roomsBooked) {
        throw new HttpError(400, `This reservation is for ${roomsBooked} room${roomsBooked === 1 ? "" : "s"}. Assign no more than that, or turn off the room limit in Settings.`);
      }

      const previousIds = assignedRoomIds(booking);
      if (previousIds.length === ids.length && previousIds.every((id) => ids.includes(id))) {
        throw new HttpError(400, "Those are the rooms already assigned. Pick a different room.");
      }

      const nowIso = new Date().toISOString();
      const snapshot = await computeAvailableRooms(db, booking);
      const assigned = ids.map((roomId) => {
        const room = snapshot.find((entry) => entry.id === roomId);
        if (!room) throw new HttpError(400, "Selected room could not be found. Please refresh.");
        if (room.isOccupiedByAnother && !room.isAssignedToBooking) throw new HttpError(400, "One of the selected rooms is no longer available. Please refresh.");
        const type = room.room_type ?? room.type ?? null;
        return { id: roomId, code: room.code ?? null, type, room_type: type, assigned_at: nowIso };
      });

      const previousDetails = (booking.checkin_details ?? {}) as Record<string, any>;
      const previousRooms = Array.isArray(previousDetails.assigned_rooms) ? previousDetails.assigned_rooms : [];
      const lines = Array.isArray(booking.rooms_allocated) ? booking.rooms_allocated : [];
      const nextLines = Array.from({ length: Math.max(lines.length, assigned.length) }, (_, index) => {
        const source = lines[index] ?? {};
        const room = assigned[index] ?? null;
        const type = room?.type ?? source.type ?? source.room_type ?? null;
        return room
          ? { ...source, room_id: room.id, code: room.code ?? source.code ?? null, type, room_type: type, assigned_at: room.assigned_at }
          : { ...source, room_id: null, code: null, assigned_at: null };
      });

      const updateDoc: Record<string, unknown> = {
        checkin_details: { ...previousDetails, assigned_rooms: assigned, assigned_room: assigned[0], last_updated_at: nowIso },
        room_id: assigned[0].id,
        room_ids: assigned.map((room) => room.id),
        rooms_allocated: nextLines,
        updated_at: new Date(nowIso),
      };
      if (staySegments(booking).length > 0) {
        const reconciled = await reconcileSegments(db, booking, assigned.map((room) => room.id));
        if (reconciled) {
          updateDoc.stay_segments = reconciled.segments;
          updateDoc.total_amount = reconciled.total;
          updateDoc.room_total = reconciled.total;
        }
      }

      const change = {
        changed_at: new Date(nowIso),
        changed_by: user?.name ?? null,
        reason,
        from: previousRooms.map((room: any) => room?.code ?? room?.id ?? null),
        to: assigned.map((room) => room.code ?? room.id),
      };
      await bookingsCollection.updateOne(bookingObjectId ? { _id: bookingObjectId } : {}, {
        $set: storeBookingRefs(updateDoc),
        $push: { room_changes: change } as any,
      });

      const updated = await bookingsCollection.findOne({ _id: bookingObjectId });
      return {
        booking: serialiseBookingDetailed(updated ?? booking, true),
        checkinDetails: await hydrateCheckinDetails((updated ?? booking)?.checkin_details ?? null),
        availableRooms: await computeAvailableRooms(db, updated ?? booking),
      };
    }

    if (action === "lookup") {
      const bookingCode = normaliseString(request.bookingCode).toUpperCase();
      const lastName = normaliseString(request.lastName);

      if (!bookingCode) {
        throw new HttpError(400, "bookingCode is required");
      }

      const booking = await bookingsCollection.findOne({
        booking_code: bookingCode,
      });

      if (!booking) {
        throw new HttpError(404, "Booking not found");
      }

      const ownsBooking =
        Boolean(account) &&
        (String(booking.user_id ?? "") === account!.id ||
          (Boolean(account!.email) &&
            normaliseString(booking.guest_email).toLowerCase() === account!.email!.toLowerCase()));
      if (!ownsBooking && !matchesLastName(String(booking.guest_name ?? ""), lastName)) {
        throw new HttpError(404, "Booking not found");
      }

      const status = withoutPending(booking.status);
      const isReady = status === "CONFIRMED" || status === "CHECKED_IN";
      if (!isReady) {
        throw new HttpError(
          409,
          "Booking not yet confirmed. Please reach out to the front desk for help.",
        );
      }

      const locked = isCheckinLocked(booking);
      // The verified owner of an editable booking may see (and edit) the full record; anyone else, and
      // everyone once it is locked, gets a summary without images, numbers or signatures.
      const details = ownsBooking && !locked
        ? await hydrateCheckinDetails(booking.checkin_details ?? null)
        : summariseCheckin(booking.checkin_details as any);

      return {
        booking: serialiseBookingDetailed({ ...booking, checkin_details: details } as Record<string, unknown>),
        checkinDetails: details,
        locked,
      };
    }

    throw new HttpError(400, "Invalid action");
  }

  /**
   * One identity-document photo for staff: the high WebP copy for the enlarged view, or the
   * untouched original as a download. Branch access is checked exactly as for admin-fetch,
   * and the response is never cached or publicly addressable.
   */
  async documentImage(user: AuthenticatedUser, params: URLSearchParams): Promise<Response> {
    const bookingId = params.get("bookingId") ?? "";
    const guestIndex = Number(params.get("guest") ?? "0");
    const sideIndex = Number(params.get("side") ?? "0");
    const variant = params.get("variant") ?? "high";
    if (!bookingId || !Number.isInteger(guestIndex) || guestIndex < 0 || !Number.isInteger(sideIndex) || sideIndex < 0) {
      throw new HttpError(400, "Invalid document photo request");
    }
    if (variant !== "high" && variant !== "low" && variant !== "original") {
      throw new HttpError(400, "Invalid document photo variant");
    }
    const booking = await mongoConnection.getDb().collection<BookingRecord>("bookings").findOne({
      _id: ensureObjectId(bookingId, "Invalid booking id"),
    });
    if (!booking) throw new HttpError(404, "Booking not found");
    assertOutlet(user, booking.outlet_id);

    const guests = Array.isArray((booking.checkin_details as any)?.guests) ? (booking.checkin_details as any).guests : [];
    const guest = guests[guestIndex];
    const file: StoredFile | null =
      (Array.isArray(guest?.document_images) ? guest.document_images[sideIndex] : sideIndex === 0 ? guest?.document_image : null) ?? null;
    if (!file || (!file.key && !file.data_url)) throw new HttpError(404, "Document photo not found");

    if (variant === "original") {
      const original = await storedFileBytes(file);
      if (!original) throw new HttpError(404, "Document photo not found");
      const extension = original.contentType === "image/png" ? "png" : original.contentType === "image/webp" ? "webp" : "jpg";
      const name = (file.file_name || `identity-document-guest-${guestIndex + 1}.${extension}`).replace(/[^A-Za-z0-9._-]+/g, "-");
      return new Response(new Uint8Array(original.bytes), {
        headers: {
          "Content-Type": original.contentType,
          "Content-Disposition": `attachment; filename="${name}"`,
          "Cache-Control": "private, no-store",
        },
      });
    }
    const webp = await documentWebp(file, variant as "low" | "high");
    if (!webp) throw new HttpError(404, "Document photo not found");
    return new Response(new Uint8Array(webp), {
      headers: { "Content-Type": "image/webp", "Cache-Control": "private, no-store" },
    });
  }

  async billing(request: BillingRequest, user: AuthenticatedUser) {
    if (!user.roles.includes("admin") && !user.roles.includes("rooms")) {
      throw new HttpError(403, "Insufficient permissions to view billing");
    }

    const bookingIdRaw = request.bookingId;
    if (!bookingIdRaw) {
      throw new HttpError(400, "bookingId is required");
    }

    const booking = await mongoConnection
      .getDb()
      .collection<BookingRecord>("bookings")
      .findOne({ _id: ensureObjectId(bookingIdRaw, "Invalid booking id") });
    if (!booking) {
      throw new HttpError(404, "Booking not found");
    }
    assertOutlet(user, booking.outlet_id);

    const checkout = request.action === "checkout";
    const payments = checkout ? parsePayments(request.payments) : [];
    return this.summariseBooking(booking, checkout, true, payments, user);
  }

  /**
   * An owner's view of their own invoice, available once the stay has ended. The same folio staff
   * print: charges, itemised food, requests, rooms and every guest's verification.
   */
  async invoiceForOwner(
    request: { bookingId?: string },
    account: { id: string; email?: string },
  ) {
    const bookingId = normaliseString(request?.bookingId);
    if (!bookingId) throw new HttpError(400, "bookingId is required");

    const booking = await mongoConnection
      .getDb()
      .collection<BookingRecord>("bookings")
      .findOne({ _id: ensureObjectId(bookingId, "Invalid booking id") });

    const ownsBooking =
      Boolean(booking) &&
      (String(booking!.user_id ?? "") === account.id ||
        (Boolean(account.email) &&
          normaliseString(booking!.guest_email).toLowerCase() === account.email!.toLowerCase()));
    // Not found and not yours look the same, so booking ids cannot be probed.
    if (!booking || !ownsBooking) throw new HttpError(404, "Booking not found");

    if (normaliseString(booking.status).toUpperCase() !== "CHECKED_OUT") {
      throw new HttpError(409, "Your invoice is available after check-out.");
    }
    return this.summariseBooking(booking, false, false, [], null);
  }

  private async summariseBooking(
    booking: BookingRecord,
    checkout: boolean,
    forStaff: boolean,
    payments: PaymentLine[],
    user: AuthenticatedUser | null,
  ) {
    const db = mongoConnection.getDb();
    const bookingsCollection = db.collection<BookingRecord>("bookings");
    const roomsCollection = db.collection<RoomRecord>("rooms_tables");
    const outletsCollection = db.collection<OutletRecord>("outlets");
    const ordersCollection = db.collection<OrderDocument>("orders");
    const bookingFilter: import("mongodb").Filter<BookingRecord> = { _id: booking._id };

    const room = booking.room_id
      ? await roomsCollection.findOne({
          _id: resolveDocumentId(booking.room_id, "Invalid room id"),
        })
      : null;
    const outlet = booking.outlet_id
      ? await outletsCollection.findOne({
          _id: resolveDocumentId(booking.outlet_id, "Invalid outlet id"),
        })
      : null;

    const bookingIdString = stringifyId(booking._id) ?? booking._id;
    const bookingIdentifiers: Array<string | import("mongodb").ObjectId> = [];
    if (bookingIdString) bookingIdentifiers.push(String(bookingIdString));
    const bookingObj = toObjectId(bookingIdString);
    if (bookingObj) bookingIdentifiers.push(bookingObj);

    const orders = await ordersCollection
      .find({ booking_id: { $in: bookingIdentifiers } } as Record<
        string,
        unknown
      >)
      .sort({ created_at: -1 })
      .toArray();

    const filteredOrders = orders.filter((order) =>
      ORDER_STATUSES_TO_INCLUDE.has(order.status ?? ""),
    );

    let foodTotal = filteredOrders.reduce((sum, order) => {
      const orderTotal = toNumber(order.total, toNumber(order.subtotal));
      return sum + orderTotal;
    }, 0);

    const checkIn = booking.check_in_date
      ? new Date(booking.check_in_date as string | number | Date)
      : null;
    const checkOut = booking.check_out_date
      ? new Date(booking.check_out_date as string | number | Date)
      : null;
    let nights = 1;
    if (
      checkIn &&
      checkOut &&
      !Number.isNaN(checkIn.getTime()) &&
      !Number.isNaN(checkOut.getTime())
    ) {
      const diff = Math.ceil(
        (checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24),
      );
      nights = Math.max(diff, 1);
    }

    const allocatedRoomTotal = Array.isArray(booking.rooms_allocated)
      ? booking.rooms_allocated.reduce((sum: number, line: any) => {
          const lineTotal =
            toNumber(line.total) ||
            toNumber(line.effective_rate) *
              toNumber(line?.perNight?.length ?? booking.nights ?? 1, 1);
          return sum + lineTotal;
        }, 0)
      : 0;

    const storedRoomPortion =
      toNumber(booking.folio_total) - toNumber(booking.food_total);
    let roomTotal =
      allocatedRoomTotal > 0
        ? allocatedRoomTotal
        : storedRoomPortion > 0
          ? storedRoomPortion
          : toNumber(booking.total_amount);

    if (roomTotal <= 0) {
      const nightlyRate = toNumber(
        booking.room_rate ?? booking.rate_per_night ?? room?.price_per_night,
      );
      if (nightlyRate > 0) {
        roomTotal = nightlyRate * nights;
      }
    }
    if (roomTotal <= 0 && room?.price_per_night) {
      roomTotal = toNumber(room.price_per_night) * nights;
    }
    if (roomTotal < 0) roomTotal = 0;

    // A stay with room lines (it was extended, or a rate was set per room) is billed from those lines.
    const segments = staySegments(booking);
    if (segments.length > 0) {
      roomTotal = Math.round(segments.reduce((sum, segment) => sum + toNumber(segment.amount), 0) * 100) / 100;
    }

    // Once checked out, the bill is what was finalised then, whatever the live rates say now.
    const frozen = String(booking.status).toUpperCase() === "CHECKED_OUT" && booking.gst ? (booking.gst as GstSummary) : null;
    if (frozen) {
      roomTotal = toNumber(booking.checkout_room_total, roomTotal);
      foodTotal = toNumber(booking.food_total, foodTotal);
    }

    const roomLines =
      segments.length > 0
        ? segments.map((segment) => ({ amount: toNumber(segment.amount), tariff: toNumber(segment.rate) }))
        : (Array.isArray(booking.rooms_allocated) ? booking.rooms_allocated : []).map((line: any) => ({
            amount: toNumber(line.total) || toNumber(line.effective_rate) * toNumber(line?.perNight?.length ?? booking.nights ?? 1, 1),
            tariff: toNumber(line.effective_rate_per_night ?? line.effective_rate ?? line.base_rate),
          }));
    const gst =
      frozen ??
      computeGst({
        roomTotal,
        foodTotal,
        nights,
        roomLines,
        roomCount: Math.max(assignedRoomIds(booking).length, roomLines.length, toNumber(booking.rooms_requested), 1),
      });
    const subtotal = Math.round((roomTotal + foodTotal) * 100) / 100;
    // Extra charges (breakage, damages, and so on) are added to the bill as they are, without GST.
    const extraCharges = (Array.isArray(booking.extra_charges) ? booking.extra_charges : []).map((entry: any) => ({
      id: String(entry?.id ?? ""),
      description: String(entry?.description ?? ""),
      amount: toNumber(entry?.amount),
      added_at: entry?.added_at ?? null,
    }));
    const extraTotal = Math.round(extraCharges.reduce((sum, entry) => sum + entry.amount, 0) * 100) / 100;
    const grandTotal = Math.round((gst.total + extraTotal) * 100) / 100;

    if (checkout) {
      const current = String(booking.status).toUpperCase();
      if (current !== "CHECKED_IN") {
        // Reception missed the check-in: once the stay is over (check-out day and time passed) it can be closed directly.
        const phase = current === "CONFIRMED" || current === "PENDING"
          ? stayPhase(booking.check_in_date as any, booking.check_out_date as any, await outletStayTimes(booking.outlet_id))
          : null;
        if (phase !== "over") {
          throw new HttpError(409, "Only a checked-in booking, or a confirmed one whose check-out time has passed, can be checked out.");
        }
      }
      const paid = Math.round(payments.reduce((sum, entry) => sum + entry.amount, 0) * 100) / 100;
      if (Math.abs(paid - grandTotal) > 0.009) {
        throw new HttpError(
          400,
          `Payments add up to ${paid.toFixed(2)} but the total payable is ${grandTotal.toFixed(2)}. Adjust the amounts and try again.`,
        );
      }
      const now = new Date();
      const received = { id: user?.id ?? "unknown", name: user?.name ?? "Staff" };
      await bookingsCollection.updateOne(bookingFilter, {
        $set: {
          status: "CHECKED_OUT",
          checked_out_at: now,
          food_total: foodTotal,
          checkout_room_total: roomTotal,
          subtotal,
          gst,
          folio_total: grandTotal,
          payments,
          payment_status: "PAID",
          paid_at: now,
          payment_received_by: whoRef(received),
          updated_at: now,
        },
      });
      Object.assign(booking, {
        status: "CHECKED_OUT",
        checked_out_at: now,
        food_total: foodTotal,
        checkout_room_total: roomTotal,
        subtotal,
        gst,
        folio_total: grandTotal,
        payments,
        payment_status: "PAID",
        paid_at: now,
        payment_received_by: received,
        updated_at: now,
      });
    }

    // What was actually ordered, for the itemised invoice.
    const orderIds = filteredOrders.map((order) => stringifyId(order._id)).filter((id): id is string => Boolean(id));
    const itemDocs = orderIds.length
      ? await db.collection("order_items").find({ order_id: { $in: filteredOrders.map((order) => order._id) } } as any).toArray()
      : [];
    const menuKeys = Array.from(new Set(itemDocs.map((item) => stringifyId(item.menu_item_id)).filter((id): id is string => Boolean(id))));
    const menuDocs = menuKeys.length
      ? await db
          .collection("menu_items")
          .find({ _id: { $in: [...menuKeys.map((id) => toObjectId(id)).filter(Boolean), ...menuKeys] } as any })
          .project({ name: 1 })
          .toArray()
      : [];
    const menuNames = new Map(menuDocs.map((doc) => [stringifyId(doc._id) ?? "", String(doc.name ?? "Item")]));
    const itemsByOrder = new Map<string, Array<{ name: string; quantity: number; price: number; notes: string | null }>>();
    for (const item of itemDocs) {
      const key = String(item.order_id);
      const list = itemsByOrder.get(key) ?? [];
      list.push({
        name: menuNames.get(stringifyId(item.menu_item_id) ?? "") ?? "Item",
        quantity: toNumber(item.quantity, 1),
        price: toNumber(item.price),
        notes: typeof item.notes === "string" && item.notes.trim() ? item.notes.trim() : null,
      });
      itemsByOrder.set(key, list);
    }

    const serialiseOrder = (order: OrderDocument) => {
      const { _id, ...rest } = order;
      const id = typeof _id === "string" ? _id : _id?.toString?.();
      return { id, ...rest, items: itemsByOrder.get(String(id)) ?? [] };
    };

    const normalisedBooking = normaliseBooking(booking, forStaff);
    if (normalisedBooking?.checkin_details) {
      normalisedBooking.checkin_details = await hydrateCheckinDetails(normalisedBooking.checkin_details);
    }

    // What prints at the top and bottom of the invoice, as set for this branch under Settings.
    const issuer = booking.outlet_id
      ? await outletsCollection.findOne({ _id: booking.outlet_id } as any)
      : null;
    const invoice = {
      legal_name: normaliseString((issuer as any)?.legal_name) || normaliseString((issuer as any)?.name),
      gstin: normaliseString((issuer as any)?.gstin),
      address: normaliseString((issuer as any)?.invoice_address) || normaliseString((issuer as any)?.address),
      phone: normaliseString((issuer as any)?.invoice_phone) || normaliseString((issuer as any)?.contact_number),
      email: normaliseString((issuer as any)?.invoice_email) || normaliseString((issuer as any)?.contact_email),
      terms: normaliseString((issuer as any)?.invoice_terms),
    };

    return {
      booking: {
        ...normalisedBooking,
        rooms_tables: serialiseEmbedded(room),
        outlets: serialiseEmbedded(outlet),
      },
      invoice,
      // What the printed invoice shows, set per branch under Settings.
      invoice_settings: await configService.getInvoiceSettings(outletKeyOf(booking.outlet_id), "invoice"),
      // The bill has its own settings.
      bill_settings: await configService.getInvoiceSettings(outletKeyOf(booking.outlet_id), "bill"),
      foodTotal,
      roomTotal,
      /** Room plus food before GST. */
      subtotal,
      gst,
      /** Breakage, damages and other charges added before check-out. Not taxed. */
      extraCharges,
      extraTotal,
      /** What the guest pays: GST included, rounded to the rupee, plus any extra charges. */
      grandTotal,
      orders: filteredOrders.map(serialiseOrder),
    };
  }
}

export const bookingService = new BookingService();
