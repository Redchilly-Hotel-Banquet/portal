import { route } from "@/server/route";
import { bookingService } from "@/server/modules/bookings/booking.service";

export const dynamic = "force-dynamic";

/**
 * Staff-only identity-document photo: ?bookingId&guest&side&variant=low|high|original.
 * Display copies are WebP; the original is served only as an explicit download.
 */
export const GET = route(
  ({ user, request }) => bookingService.documentImage(user!, new URL(request.url).searchParams),
  { roles: ["admin", "rooms"] },
);
