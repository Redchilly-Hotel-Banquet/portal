/**
 * The housekeeping inspection checklists. These are the starting checklists (check-in and check-out); once seeded,
 * administrators and floor managers edit them, and add their own, under Housekeeping > Checklists.
 */
export type ChecklistItem = { id: string; text: string };
export type ChecklistSection = { title: string; items: ChecklistItem[] };
export type Checklist = { key: string; title: string; subtitle: string; sections: ChecklistSection[]; daily: boolean };
/** A checklist as saved: `daily` ones are done once per room per day; the others (random inspections) any number of times. */
export type Template = Checklist & { id: string; active: boolean; builtin: boolean; sort_order: number };

const section = (prefix: string, start: number, title: string, texts: string[]): ChecklistSection => ({
  title,
  items: texts.map((text, index) => ({ id: `${prefix}${start + index}`, text })),
});

export const DEFAULT_CHECKLISTS: Checklist[] = [
  {
    key: "checkin",
    daily: true,
    title: "Room check-in inspection",
    subtitle: "Pre-arrival room readiness and quality-control checklist",
    sections: [
      section("ci", 1, "Room and equipment", [
        "Air-conditioning unit operational",
        "Geyser operational; hot water available",
        "Ceiling fan operational",
        "All lights and bulbs operational",
        "Television operational; remote available",
      ]),
      section("ci", 6, "Guest amenities and linen", [
        "Mosquito repellent available",
        "Room freshener available",
        "Toiletries stocked (soap, shampoo, conditioner)",
        "Bath, hand and face towels provided",
        "Bed linen clean and bed properly made",
        "Pillows and blankets provided",
        "Toilet paper roll provided",
        "Drinking water bottles provided",
        "Dustbin clean and fitted with liner",
      ]),
      section("ci", 15, "Cleanliness and safety", [
        "Room surfaces and floor clean",
        "Bathroom clean; no visible hair or stains",
        "Mirrors and glass surfaces clean",
        "Door lock and latch operational",
        "Windows and curtains in good working order",
      ]),
    ],
  },
  {
    key: "checkout",
    daily: true,
    title: "Room check-out inspection",
    subtitle: "Departure room inspection, inventory and energy-control checklist",
    sections: [
      section("co", 1, "Shutdown and security", [
        "Air-conditioning switched OFF",
        "Geyser switched OFF",
        "Ceiling fan switched OFF",
        "All lights switched OFF",
        "Television switched OFF",
        "Bathroom exhaust fan switched OFF",
        "Mosquito repellent device switched OFF / inactive",
        "Room freshener device switched OFF / inactive",
        "Kettle, iron and hair dryer unplugged",
        "All taps closed",
        "Windows and balcony doors closed",
      ]),
      section("co", 12, "Room inventory and guest items", [
        "Mosquito repellent present",
        "Room freshener present",
        "Towels collected; quantity checked",
        "Bed sheets and pillow covers collected",
        "Toiletries quantity checked",
        "Television remote control present",
        "Hangers present",
        "Minibar checked",
        "Room safe checked empty and left closed",
        "Guest key card collected",
      ]),
    ],
  },
];

export const ANSWERS = ["yes", "no", "na"] as const;
export type Answer = (typeof ANSWERS)[number];
export const ANSWER_LABEL: Record<Answer, string> = { yes: "Yes", no: "No", na: "N/A" };

export const itemsOf = (checklist: Pick<Checklist, "sections">): ChecklistItem[] => checklist.sections.flatMap((entry) => entry.items);

/** Photos and videos attached to an inspection. */
export type MediaRef = { key: string; type: "image" | "video"; name: string; size: number };
export const MAX_MEDIA = 12;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
