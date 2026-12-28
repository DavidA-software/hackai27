// join walk-in queue / list queue entries
//
// POST { qrToken } or { applicationId } -> gives that person the next number
// GET  ?status=WAITING                  -> lists the line (status is optional)
import { z } from "zod";
import { db } from "../../../../../../prisma/db";
import { parseOrThrow } from "@/lib/admin-applications";
import { getHackathon } from "@/lib/applications";
import { ApiError, handle, requireRole } from "@/lib/auth";

const joinSchema = z
  .object({
    qrToken: z.string().trim().min(1).optional(),
    applicationId: z.string().trim().min(1).optional(),
  })
  .refine((b) => Boolean(b.qrToken) !== Boolean(b.applicationId), {
    message: "Send either qrToken or applicationId.",
  });

const listSchema = z.object({
  status: z.enum(["WAITING", "CALLED", "ADMITTED", "SKIPPED", "EXPIRED", "CANCELLED"]).optional(),
});

export function POST(request: Request) {
  return handle(async () => {
    // 1. Who is adding them, and who are they adding?
    await requireRole(["VOLUNTEER", "ORGANIZER", "ADMIN"]); // ASK KRITI: or do hackers join from their own phone?
    const body = parseOrThrow(joinSchema, await request.json().catch(() => null), "Invalid walk-in.");
    const hackathon = await getHackathon();

    // 2. Find their application. Even walk-ins need one.
    const app = await db.orm.public.HackerApplication.where({
      hackathonId: hackathon.id,
      ...(body.qrToken ? { qrToken: body.qrToken } : { id: body.applicationId }),
    }).first();
    if (!app || app.status === "DRAFT") {
      throw new ApiError(404, "NOT_FOUND", "Walk-ins need a submitted application first.");
    }
    if (app.status === "CHECKED_IN") {
      throw new ApiError(409, "ALREADY_CHECKED_IN", "They're already checked in.");
    }
    if (app.status === "CONFIRMED") {
      throw new ApiError(409, "NOT_A_WALK_IN", "They have a confirmed spot. Use normal check-in.");
    }

    return db.transaction(async (tx) => {
      // 3. Are walk-ins open? Updating the row also locks it, so two people can't get the same number.
      const event = await tx.orm.public.Hackathon.where({ id: hackathon.id, walkInEnabled: true }).update({
        walkInEnabled: true,
      });
      if (!event) throw new ApiError(409, "WALK_INS_CLOSED", "Walk-ins aren't open right now.");

      // 4. Are they already in line?
      const existing = await tx.orm.public.WalkInQueueEntry.where({ applicationId: app.id }).first();
      if (existing && ["WAITING", "CALLED", "ADMITTED"].includes(existing.status)) {
        throw new ApiError(409, "ALREADY_IN_LINE", `They already have number ${existing.queueNumber}.`);
      }

      // 5. Take the next number, then raise it by one for the next person
      const queueNumber = event.nextWalkInNumber;
      await tx.orm.public.Hackathon.where({ id: hackathon.id }).update({ nextWalkInNumber: queueNumber + 1 });

      // 6. Save their place. Someone who was skipped or expired goes to the back of the line.
      const place = { queueNumber, status: "WAITING" as const, queuedAt: new Date() };
      const entry = await tx.orm.public.WalkInQueueEntry.upsert({
        create: { hackathonId: hackathon.id, applicationId: app.id, ...place },
        update: { ...place, calledAt: null, calledById: null, expiresAt: null, admittedAt: null },
        conflictOn: { applicationId: app.id },
      });
      return { id: entry.id, queueNumber: entry.queueNumber, status: entry.status };
    });
  });
}

export function GET(request: Request) {
  return handle(async () => {
    await requireRole(["VOLUNTEER", "ORGANIZER", "ADMIN"]); // ASK KRITI: volunteers too?
    const query = parseOrThrow(
      listSchema,
      Object.fromEntries(new URL(request.url).searchParams),
      "Invalid queue filter.",
    );
    const hackathon = await getHackathon();

    const rows = await db.orm.public.WalkInQueueEntry.where({
      hackathonId: hackathon.id,
      ...(query.status ? { status: query.status } : {}),
    })
      .include("application", (a) => a.include("user", (u) => u.select("firstName", "lastName")))
      .orderBy((q) => q.queueNumber.asc())
      .all();

    return {
      walkInEnabled: hackathon.walkInEnabled,
      entries: rows.map((row) => ({
        id: row.id,
        applicationId: row.applicationId,
        queueNumber: row.queueNumber,
        status: row.status,
        firstName: row.application?.user?.firstName ?? "",
        lastName: row.application?.user?.lastName ?? "",
        queuedAt: row.queuedAt,
        calledAt: row.calledAt,
        expiresAt: row.expiresAt,
      })),
    };
  });
}