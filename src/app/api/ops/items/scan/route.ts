// validate & record HackathonItemScan (meals, drinks, swag)
//
// POST { qrToken, itemId, overrideGroup? }
import { z } from "zod";
import { db } from "../../../../../../prisma/db";
import { parseOrThrow } from "@/lib/admin-applications";
import { getHackathon } from "@/lib/applications";
import { ApiError, handle, requireRole } from "@/lib/auth";

const bodySchema = z.object({
  qrToken: z.string().trim().min(1),
  itemId: z.string().trim().min(1),
  overrideGroup: z.boolean().default(false),
});

export function POST(request: Request) {
  return handle(async () => {
    // 1. Who is scanning, and what did they send?
    const staff = await requireRole(["VOLUNTEER", "ORGANIZER", "ADMIN"]); // ASK KRITI: volunteers too?
    const body = parseOrThrow(bodySchema, await request.json().catch(() => null), "Invalid item scan.");
    const hackathon = await getHackathon();

    // 2. Is this item being handed out right now?
    const item = await db.orm.public.HackathonItem.where({ id: body.itemId, hackathonId: hackathon.id }).first();
    if (!item) throw new ApiError(404, "ITEM_NOT_FOUND", "That item doesn't exist.");

    const now = new Date();
    if (!item.isActive || (item.startsAt && now < item.startsAt) || (item.endsAt && now > item.endsAt)) {
      throw new ApiError(409, "ITEM_NOT_AVAILABLE", `${item.name} isn't being handed out right now.`);
    }

    // 3. Whose QR code is it, and are they checked in?
    const app = await db.orm.public.HackerApplication.where({
      hackathonId: hackathon.id,
      qrToken: body.qrToken,
    }).first();
    if (!app) throw new ApiError(404, "NOT_FOUND", "No application matches that code.");

    const hacker = await db.orm.public.User.where({ id: app.userId }).first();
    if (!hacker) throw new ApiError(404, "NOT_FOUND", "That hacker's account is missing.");
    const name = `${hacker.firstName} ${hacker.lastName}`;

    if (app.status !== "CHECKED_IN") { // ASK KRITI: check them in automatically instead?
      throw new ApiError(409, "NOT_CHECKED_IN", `${name} needs to check in first.`);
    }

    // 4. Is it their meal group's turn? An empty list means everyone.
    const groups = item.allowedMealGroups;
    const groupAllowed = groups.length === 0 || (app.mealGroup !== null && groups.includes(app.mealGroup));
    if (!groupAllowed && !body.overrideGroup) { // ASK KRITI: who may override?
      throw new ApiError(409, "WRONG_MEAL_GROUP", `${item.name} isn't open to ${name}'s meal group.`);
    }

    // 5. Are they under the limit? If so, save the scan.
    const used = await db.transaction(async (tx) => {
      // Updating the row locks it, so a second scan of the same person waits its turn.
      const locked = await tx.orm.public.HackerApplication.where({ id: app.id, status: "CHECKED_IN" }).update({
        status: "CHECKED_IN",
      });
      if (!locked) throw new ApiError(409, "STATUS_CHANGED", `${name}'s status just changed. Scan again.`);

      const earlier = await tx.orm.public.HackathonItemScan.where({ applicationId: app.id, itemId: item.id }).all();
      if (earlier.length >= item.maxPerHacker) {
        throw new ApiError(409, "LIMIT_REACHED", `${name} already got ${item.name} (limit ${item.maxPerHacker}).`);
      }

      await tx.orm.public.HackathonItemScan.create({
        applicationId: app.id,
        itemId: item.id,
        scannedById: staff.id,
        overrideGroup: !groupAllowed,
      });
      return earlier.length + 1;
    });

    // 6. Tell the screen what happened
    return { item: item.name, used, limit: item.maxPerHacker, hacker: { name, mealGroup: app.mealGroup } };
  });
}