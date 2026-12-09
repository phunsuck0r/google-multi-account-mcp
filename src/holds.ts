import { q } from "./db.js";

// Drafts marked hold: gmail_send_draft refuses them, so only a person in Gmail can send them.
// Gmail keeps a draft's id across updates, so the hold survives gmail_update_draft.

export async function holdDraft(account: string, draftId: string) {
  await q("insert into held_drafts (account, draft_id) values ($1,$2) on conflict do nothing", [account, draftId]);
}

export async function isHeld(account: string, draftId: string) {
  return (await q("select 1 from held_drafts where account=$1 and draft_id=$2", [account, draftId])).length > 0;
}

export async function releaseDraft(account: string, draftId: string) {
  await q("delete from held_drafts where account=$1 and draft_id=$2", [account, draftId]);
}
