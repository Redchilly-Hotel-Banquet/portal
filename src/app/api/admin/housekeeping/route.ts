import { route } from "@/server/route";
import { housekeepingService } from "@/server/modules/housekeeping/housekeeping.service";

// Administrators, floor managers and housekeeping staff record and review the daily room inspections. Editing the checklists is for administrators only (checked in the service).
export const POST = route(({ body, user }) => housekeepingService.handle(body, user!), { roles: ["admin", "floor_manager", "housekeeping"] });
