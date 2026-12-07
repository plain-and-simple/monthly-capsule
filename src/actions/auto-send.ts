"use server";

import { revalidatePath } from "next/cache";
import { refreshAutoClose } from "@/lib/auto-send-store";
import { requireOwnerUncached } from "@/lib/session";
import { createAdminClient } from "@/lib/supabase";

export type AutoSendState = { error?: string; ok?: boolean } | null;

export async function updateAutoSend(_prev: AutoSendState, formData: FormData): Promise<AutoSendState> {
  const groupId = String(formData.get("groupId") ?? "");
  await requireOwnerUncached(groupId);
  const sendAfterClose = String(formData.get("auto_send_after_close") ?? "") === "1";
  const closeAfterLast = String(formData.get("auto_close_after_last_submit") ?? "") === "1";

  const admin = createAdminClient();
  const { error } = await admin
    .from("groups")
    .update({ auto_send_after_close: sendAfterClose, auto_close_after_last_submit: closeAfterLast })
    .eq("id", groupId);
  if (error) return { error: "Could not save." };

  // Turning option B on when everyone has already submitted starts the grace;
  // turning it off cancels a pending close.
  await refreshAutoClose(groupId);
  revalidatePath(`/g/${groupId}`);
  revalidatePath(`/g/${groupId}/settings`);
  return { ok: true };
}
