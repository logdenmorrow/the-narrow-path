import { NextRequest, NextResponse } from "next/server";
import { authorizeCronRequest } from "@/lib/route-auth";
import { sendPushNotification, type PushSubscriptionRow } from "@/lib/push/send";
import { createAdminClient } from "@/lib/supabase/admin";

type ReminderType = "morning_scripture" | "night_prayer";

type DueReminder = {
  reminder_slot_id: string;
  reminder_type: ReminderType;
  user_id: string;
  reminder_date: string;
  local_time: string;
  timezone: string;
};

type ReminderSendSummary = DueReminder & {
  status: "sent" | "failed" | "skipped";
  attempted: number;
  succeeded: number;
  failed: number;
  revoked: number;
};

const DEFAULT_LOOKBACK_MINUTES = 90;
const MAX_LOOKBACK_MINUTES = 90;
const DUE_REMINDER_PAGE_SIZE = 500;
const REMINDER_TITLE = "The Narrow Path";
const REMINDER_URL = "/app";
const REMINDER_BODY_BY_TYPE: Record<ReminderType, string> = {
  morning_scripture: "Start the day with Scripture.",
  night_prayer: "End the day in prayer.",
};

function getLookbackMinutes(value: string | null) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_LOOKBACK_MINUTES;
  }

  return Math.min(Math.floor(parsed), MAX_LOOKBACK_MINUTES);
}

function isUniqueConstraintError(error: { code?: string; message?: string }) {
  return (
    error.code === "23505" ||
    error.message?.toLowerCase().includes("duplicate key")
  );
}

async function loadActiveSubscriptions({
  admin,
  userId,
}: {
  admin: ReturnType<typeof createAdminClient>;
  userId: string;
}) {
  const { data, error } = await admin
    .from("push_subscriptions")
    .select("id, user_id, endpoint, p256dh, auth, failure_count")
    .eq("user_id", userId)
    .eq("is_active", true)
    .order("last_seen_at", { ascending: false });

  if (error) {
    throw new Error(error.message);
  }

  return (data ?? []) as PushSubscriptionRow[];
}

async function updateReminderSend({
  admin,
  sendId,
  status,
  broadcastId,
  attempted,
  succeeded,
  failed,
  revoked,
  errorMessage,
}: {
  admin: ReturnType<typeof createAdminClient>;
  sendId: string;
  status: "sent" | "failed" | "skipped";
  broadcastId?: string | null;
  attempted: number;
  succeeded: number;
  failed: number;
  revoked: number;
  errorMessage?: string | null;
}) {
  const { error } = await admin
    .from("notification_reminder_sends")
    .update({
      status,
      broadcast_id: broadcastId ?? null,
      attempted_count: attempted,
      success_count: succeeded,
      failure_count: failed,
      revoked_count: revoked,
      error_message: errorMessage ?? null,
      sent_at: new Date().toISOString(),
    })
    .eq("id", sendId);

  if (error) {
    throw new Error(error.message);
  }
}

async function updateBroadcast({
  admin,
  broadcastId,
  status,
  attempted,
  succeeded,
  failed,
  revoked,
  errorMessage,
}: {
  admin: ReturnType<typeof createAdminClient>;
  broadcastId: string;
  status: "sent" | "failed";
  attempted: number;
  succeeded: number;
  failed: number;
  revoked: number;
  errorMessage?: string | null;
}) {
  const { error } = await admin
    .from("notification_broadcasts")
    .update({
      status,
      attempted_count: attempted,
      success_count: succeeded,
      failure_count: failed,
      revoked_count: revoked,
      sent_at: new Date().toISOString(),
      error_message: errorMessage ?? null,
    })
    .eq("id", broadcastId);

  if (error) {
    throw new Error(error.message);
  }
}

async function sendDueReminder({
  admin,
  reminder,
}: {
  admin: ReturnType<typeof createAdminClient>;
  reminder: DueReminder;
}): Promise<ReminderSendSummary> {
  const { data: reminderSend, error: reminderSendError } = await admin
    .from("notification_reminder_sends")
    .insert({
      user_id: reminder.user_id,
      reminder_slot_id: reminder.reminder_slot_id,
      reminder_type: reminder.reminder_type,
      reminder_date: reminder.reminder_date,
      timezone: reminder.timezone,
      local_time: reminder.local_time,
      status: "sending",
    })
    .select("id")
    .single();

  if (reminderSendError) {
    if (isUniqueConstraintError(reminderSendError)) {
      return {
        ...reminder,
        status: "skipped",
        attempted: 0,
        succeeded: 0,
        failed: 0,
        revoked: 0,
      };
    }

    throw new Error(reminderSendError.message);
  }

  const reminderBody = REMINDER_BODY_BY_TYPE[reminder.reminder_type];

  const { data: broadcast, error: broadcastError } = await admin
    .from("notification_broadcasts")
    .insert({
      title: REMINDER_TITLE,
      body: reminderBody,
      target_url: REMINDER_URL,
      audience: `reminder:${reminder.reminder_type}`,
      status: "sending",
    })
    .select("id")
    .single();

  if (broadcastError) {
    await updateReminderSend({
      admin,
      sendId: reminderSend.id,
      status: "failed",
      broadcastId: null,
      attempted: 0,
      succeeded: 0,
      failed: 1,
      revoked: 0,
      errorMessage: broadcastError.message,
    });
    throw new Error(broadcastError.message);
  }

  const subscriptions = await loadActiveSubscriptions({
    admin,
    userId: reminder.user_id,
  });

  if (subscriptions.length === 0) {
    const errorMessage = "No active push subscriptions for reminder user.";

    await updateReminderSend({
      admin,
      sendId: reminderSend.id,
      status: "skipped",
      broadcastId: broadcast.id,
      attempted: 0,
      succeeded: 0,
      failed: 0,
      revoked: 0,
      errorMessage,
    });
    await updateBroadcast({
      admin,
      broadcastId: broadcast.id,
      status: "failed",
      attempted: 0,
      succeeded: 0,
      failed: 0,
      revoked: 0,
      errorMessage,
    });

    return {
      ...reminder,
      status: "skipped",
      attempted: 0,
      succeeded: 0,
      failed: 0,
      revoked: 0,
    };
  }

  const summary = {
    attempted: subscriptions.length,
    succeeded: 0,
    failed: 0,
    revoked: 0,
  };

  for (const subscription of subscriptions) {
    try {
      const result = await sendPushNotification({
        supabase: admin,
        broadcastId: broadcast.id,
        subscription,
        payload: {
          title: REMINDER_TITLE,
          body: reminderBody,
          url: REMINDER_URL,
        },
      });

      if (result.status === "sent") {
        summary.succeeded += 1;
      } else if (result.status === "revoked") {
        summary.revoked += 1;
      } else {
        summary.failed += 1;
      }
    } catch (error) {
      console.error("Reminder push send failed.", {
        userId: reminder.user_id,
        reminderType: reminder.reminder_type,
        reminderDate: reminder.reminder_date,
        error,
      });
      summary.failed += 1;
    }
  }

  const status = summary.succeeded > 0 ? "sent" : "failed";
  const errorMessage =
    summary.succeeded > 0 ? null : "No reminder notifications were delivered.";

  await updateReminderSend({
    admin,
    sendId: reminderSend.id,
    status,
    broadcastId: broadcast.id,
    attempted: summary.attempted,
    succeeded: summary.succeeded,
    failed: summary.failed,
    revoked: summary.revoked,
    errorMessage,
  });
  await updateBroadcast({
    admin,
    broadcastId: broadcast.id,
    status,
    attempted: summary.attempted,
    succeeded: summary.succeeded,
    failed: summary.failed,
    revoked: summary.revoked,
    errorMessage,
  });

  return {
    ...reminder,
    status,
    ...summary,
  };
}

export async function GET(request: NextRequest) {
  const unauthorizedResponse = authorizeCronRequest(
    request.headers.get("authorization")
  );

  if (unauthorizedResponse) {
    return unauthorizedResponse;
  }

  const { searchParams } = new URL(request.url);
  const dryRun = searchParams.get("dryRun") === "1";
  const lookbackMinutes = getLookbackMinutes(searchParams.get("lookbackMinutes"));
  const now = new Date();
  const admin = createAdminClient();

  const windowStart = new Date(now.getTime() - lookbackMinutes * 60_000);
  const due: DueReminder[] = [];

  for (let offset = 0; ; offset += DUE_REMINDER_PAGE_SIZE) {
    const { data, error } = await admin
      .rpc("list_due_notification_reminders", {
        p_window_start: windowStart.toISOString(),
        p_now: now.toISOString(),
      })
      .select("reminder_slot_id, reminder_type, user_id, reminder_date, local_time, timezone, sort_order")
      .order("sort_order", { ascending: true })
      .order("reminder_slot_id", { ascending: true })
      .range(offset, offset + DUE_REMINDER_PAGE_SIZE - 1);

    if (error) {
      return NextResponse.json(
        { error: `Unable to load due reminders: ${error.message}` },
        { status: 500 }
      );
    }

    const page = (data ?? []) as DueReminder[];
    for (const { reminder_slot_id, reminder_type, user_id, reminder_date, local_time, timezone } of page) {
      due.push({ reminder_slot_id, reminder_type, user_id, reminder_date, local_time, timezone });
    }

    if (page.length < DUE_REMINDER_PAGE_SIZE) {
      break;
    }
  }

  if (dryRun) {
    console.log("Reminder due detection checked slots.", {
      checkedCount: due.length,
      dueCount: due.length,
      lookbackMinutes,
      dryRun,
    });

    return NextResponse.json({
      dryRun,
      detectionOnly: true,
      now: now.toISOString(),
      lookbackMinutes,
      checkedCount: due.length,
      dueCount: due.length,
      sentCount: 0,
      skippedCount: 0,
      attempted: 0,
      succeeded: 0,
      failed: 0,
      revoked: 0,
      due,
      results: [],
    });
  }

  const results: ReminderSendSummary[] = [];

  for (const reminder of due) {
    try {
      results.push(await sendDueReminder({ admin, reminder }));
    } catch (error) {
      console.error("Reminder send failed.", {
        userId: reminder.user_id,
        reminderType: reminder.reminder_type,
        reminderDate: reminder.reminder_date,
        error,
      });
      results.push({
        ...reminder,
        status: "failed",
        attempted: 0,
        succeeded: 0,
        failed: 1,
        revoked: 0,
      });
    }
  }

  const aggregate = results.reduce(
    (totals, result) => ({
      attempted: totals.attempted + result.attempted,
      succeeded: totals.succeeded + result.succeeded,
      failed: totals.failed + result.failed,
      revoked: totals.revoked + result.revoked,
    }),
    { attempted: 0, succeeded: 0, failed: 0, revoked: 0 }
  );

  console.log("Reminder cron processed due reminders.", {
    checkedCount: due.length,
    dueCount: due.length,
    sentCount: results.filter((result) => result.status === "sent").length,
    skippedCount: results.filter((result) => result.status === "skipped").length,
    lookbackMinutes,
    dryRun: false,
  });

  return NextResponse.json({
    dryRun,
    detectionOnly: false,
    now: now.toISOString(),
    lookbackMinutes,
    checkedCount: due.length,
    dueCount: due.length,
    sentCount: results.filter((result) => result.status === "sent").length,
    skippedCount: results.filter((result) => result.status === "skipped").length,
    attempted: aggregate.attempted,
    succeeded: aggregate.succeeded,
    failed: aggregate.failed,
    revoked: aggregate.revoked,
    due,
    results,
  });
}
