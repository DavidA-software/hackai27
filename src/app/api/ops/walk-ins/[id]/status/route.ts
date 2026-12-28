// CALL / ADMIT / SKIP / EXPIRE walk-in
//
// PATCH { status: "CALLED" | "ADMITTED" | "SKIPPED" | "EXPIRED" }
// The [id] in the address is the queue entry's id, not the application's.
import { z } from "zod";
import { db } from "../../../../../../../prisma/db";
import { parseOrThrow } from "@/lib/admin-applications";
import { getHackathon } from "@/lib/applications";
import { ApiError, handle, requireRole } from "@/lib/auth";

const MINUTES_TO_SHOW_UP = 10; // ASK KRITI: how long do they get after being called?

const bodySchema = z.object({
  status: z.enum(["CALLED", "ADMITTED", "SKIPPED", "EXPIRED"]),
});

// Which moves are allowed from each status. Anything not listed is refused.
const NEXT: Record<string, string[]> = {
  WAITING: ["CALLED", "SKIPPED"],
  CALLED: ["ADMITTED", "SKIPPED", "EXPIRED"],
};

export function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    // 1. Who is doing this, and what are they changing it to?
    const staff = await requireRole(["VOLUNTEER", "ORGANIZER", "ADMIN"]); // ASK KRITI: volunteers too?
    const { status } = parseOrThrow(bodySchema, await request.json().catch(() => null), "Invalid walk-in status.");
    const { id } = await params;
    const hackathon = await getHackathon();

    // 2. Find their place in line
    const entry = await db.orm.public.WalkInQueueEntry.where({ id, hackathonId: hackathon.id }).first();
    if (!entry) throw new ApiError(404, "NOT_FOUND", "That person isn't in the walk-in line.");

    // 3. Is this move allowed?
    if (!NEXT[entry.status]?.includes(status)) {
      throw new ApiError(409, "INVALID_STATUS", `Number ${entry.queueNumber} is ${entry.status}, so it can't become ${status}.`);
    }

    // 4. Save it, plus who called them and when
    const now = new Date();
    const updated = await db.orm.public.WalkInQueueEntry.where({ id, status: entry.status }).update({
      status,
      ...(status === "CALLED"
        ? {
            calledAt: now,
            calledById: staff.id,
            expiresAt: new Date(now.getTime() + MINUTES_TO_SHOW_UP * 60_000),
          }
        : {}),
      ...(status === "ADMITTED" ? { admittedAt: now } : {}),
    });
    if (!updated) throw new ApiError(409, "STATUS_CHANGED", "Someone else just changed this. Refresh and try again.");

    return {
      id: updated.id,
      queueNumber: updated.queueNumber,
      status: updated.status,
      calledAt: updated.calledAt,
      expiresAt: updated.expiresAt,
      admittedAt: updated.admittedAt,
    };
  });
}