import { route } from "@/server/route";
import { userService } from "@/server/modules/users/user.service";

export const dynamic = "force-dynamic";

/** The signed-in owner's saved ID photo: ?variant=low|high|original (original downloads). */
export const GET = route(
  ({ user, request }) => userService.savedDocumentImage(user!, new URL(request.url).searchParams.get("variant") ?? "high"),
  { authenticated: true },
);
