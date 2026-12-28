// create HackerCheckIn (QR scan/manual or walk-in)
//
// POST { qrToken } when scanning, or { applicationId } when picking from a list
import { z } from "zod";
import { db } from "../../../../../prisma/db";
import { parseOrThrow } from "@/lib/admin-applications";
import { getHackathon } from "@/lib/applications";
import { ApiError, handle, requireRole } from "@/lib/auth";

const bodySchema = z
  .object({
    qrToken: z.string().trim().min(1).optional(),
    applicationId: z.string().trim().min(1).optional(),
  })
  .refine((b) => Boolean(b.qrToken) !== Boolean(b.applicationId), {
    message: "Send either qrToken or applicationId.",
  });

export function POST(request: Request) {
  return handle(async () => {
    // 1. Who is scanning?
    const staff = await requireRole(["VOLUNTEER", "ORGANIZER", "ADMIN"]); // ASK KRITI: volunteers too?

    // 2. What did they send?
    const body = parseOrThrow(bodySchema, await request.json().catch(() => null), "Invalid check-in.");

    // 3. Find the application, for this hackathon only
    const hackathon = await getHackathon();
    const app = await db.orm.public.HackerApplication.where({
      hackathonId: hackathon.id,
      ...(body.qrToken ? { qrToken: body.qrToken } : { id: body.applicationId }),
    }).first();
    if (!app) throw new ApiError(404, "NOT_FOUND", "No application matches that code.");

    const hacker = await db.orm.public.User.where({ id: app.userId }).first();
    if (!hacker) throw new ApiError(404, "NOT_FOUND", "That hacker's account is missing.");
    const name = `${hacker.firstName} ${hacker.lastName}`;

    // 4. Are they allowed in?
    if (app.status === "CHECKED_IN") {
      throw new ApiError(409, "ALREADY_CHECKED_IN", `${name} is already checked in.`);
    }
        const place = await db.orm.public.WalkInQueueEntry.where({ applicationId: app.id }).first();
    const isWalkIn = app.status !== "CONFIRMED" && place?.status === "ADMITTED";
    if (app.status !== "CONFIRMED" && !isWalkIn) { // ASK KRITI: let ACCEPTED in too?
      throw new ApiError(409, "NOT_CONFIRMED", `${name} can't check in. Their status is ${app.status}.`);
    }

    // 5. Save both changes together, or neither
    const checkIn = await db.transaction(async (tx) => {
      const updated = await tx.orm.public.HackerApplication.where({ id: app.id, status: app.status }).update({
        status: "CHECKED_IN",
      });
      if (!updated) {
        throw new ApiError(409, "STATUS_CHANGED", `${name}'s status just changed. Scan again.`);
      }

      return tx.orm.public.HackerCheckIn.create({
        applicationId: app.id,
        method: body.qrToken ? "QR_SCAN" : "MANUAL_LIST",
                isWalkIn,
        previousAppStatus: app.status,
        qrTokenScanned: body.qrToken ?? null,
        checkedInById: staff.id,
      });
    });

    // 6. Tell the screen who just arrived
    return {
      checkedInAt: checkIn.checkedInAt,
      hacker: { name, mealGroup: app.mealGroup, shirtSize: app.shirtSize },
    };
  });
}