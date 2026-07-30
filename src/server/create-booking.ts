import type { Selectable } from "kysely";
import type {
  AppDatabase,
  BookingTable,
} from "../db";
import { jsonError } from "../errors";

interface CreateBookingBody {
  userId?: unknown;
  slotId?: unknown;
  idempotencyKey?: unknown;
}

type Booking = Selectable<BookingTable>;

function serializeBooking(row: Booking) {
  return {
    id: row.id,
    userId: row.user_id,
    slotId: row.slot_id,
    status: row.status,
  };
}

async function readBody(request: Request): Promise<CreateBookingBody | null> {
  try {
    return (await request.json()) as CreateBookingBody;
  } catch {
    return null;
  }
}

export async function handleCreateBookingRequest(
  request: Request,
  db: AppDatabase,
): Promise<Response> {
  const body = await readBody(request);
  if (!body || typeof body !== "object") {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "userId, slotId and idempotencyKey are required",
    );
  }

  const { userId, slotId, idempotencyKey } = body;

  if (
    typeof userId !== "number" ||
    !Number.isInteger(userId) ||
    userId <= 0 ||
    typeof slotId !== "number" ||
    !Number.isInteger(slotId) ||
    slotId <= 0 ||
    typeof idempotencyKey !== "string" ||
    idempotencyKey.trim().length === 0
  ) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "userId, slotId and idempotencyKey are required",
    );
  }

  const trimmedKey = idempotencyKey.trim();

  try {
    const result = await db.transaction().execute(async (tx) => {
      // 1. Idempotency check
      const existingBooking = await tx
        .selectFrom("bookings")
        .selectAll()
        .where("idempotency_key", "=", trimmedKey)
        .executeTakeFirst();

      if (existingBooking) {
        if (
          existingBooking.user_id === userId &&
          existingBooking.slot_id === slotId
        ) {
          return {
            status: 200,
            body: serializeBooking(existingBooking),
          };
        }
        return {
          status: 409,
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already used for a different booking",
          },
        };
      }

      // 2. User existence check
      const user = await tx
        .selectFrom("users")
        .select("id")
        .where("id", "=", userId)
        .executeTakeFirst();

      if (!user) {
        return {
          status: 404,
          error: {
            code: "USER_NOT_FOUND",
            message: "User was not found",
          },
        };
      }

      // 3. User duplicate booking check for this slot
      const existingUserSlotBooking = await tx
        .selectFrom("bookings")
        .select("id")
        .where("user_id", "=", userId)
        .where("slot_id", "=", slotId)
        .executeTakeFirst();

      if (existingUserSlotBooking) {
        return {
          status: 409,
          error: {
            code: "ALREADY_BOOKED",
            message: "User has already booked this slot",
          },
        };
      }

      // 4. Slot existence check
      const slot = await tx
        .selectFrom("slots")
        .select(["id", "remaining"])
        .where("id", "=", slotId)
        .executeTakeFirst();

      if (!slot) {
        return {
          status: 404,
          error: {
            code: "SLOT_NOT_FOUND",
            message: "Slot was not found",
          },
        };
      }

      if (slot.remaining <= 0) {
        return {
          status: 409,
          error: {
            code: "SLOT_FULL",
            message: "Slot is fully booked",
          },
        };
      }

      // 5. Atomic decrement slot remaining
      const updateResult = await tx
        .updateTable("slots")
        .set(({ eb }) => ({
          remaining: eb("remaining", "-", 1),
        }))
        .where("id", "=", slotId)
        .where("remaining", ">", 0)
        .executeTakeFirst();

      if (Number(updateResult.numUpdatedRows) === 0) {
        return {
          status: 409,
          error: {
            code: "SLOT_FULL",
            message: "Slot is fully booked",
          },
        };
      }

      // 6. Insert new booking
      const newBooking = await tx
        .insertInto("bookings")
        .values({
          user_id: userId,
          slot_id: slotId,
          idempotency_key: trimmedKey,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      return {
        status: 201,
        body: serializeBooking(newBooking),
      };
    });

    if ("error" in result && result.error) {
      return jsonError(result.status, result.error.code, result.error.message);
    }

    return Response.json(result.body, { status: result.status });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (errorMsg.includes("UNIQUE constraint failed: bookings.idempotency_key")) {
      const existing = await db
        .selectFrom("bookings")
        .selectAll()
        .where("idempotency_key", "=", trimmedKey)
        .executeTakeFirst();
      if (existing) {
        if (existing.user_id === userId && existing.slot_id === slotId) {
          return Response.json(serializeBooking(existing), { status: 200 });
        }
        return jsonError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key already used for a different booking",
        );
      }
    }
    if (
      errorMsg.includes(
        "UNIQUE constraint failed: bookings.user_id, bookings.slot_id",
      )
    ) {
      return jsonError(
        409,
        "ALREADY_BOOKED",
        "User has already booked this slot",
      );
    }

    return jsonError(500, "INTERNAL_ERROR", "Unexpected booking error");
  }
}
