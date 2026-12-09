// Auto-accept-invite settings card: pure helpers plus the one DOM renderer.
// The data comes from the Tauri command `get_friend_directory`
// (src-tauri/src/invites.rs friend_directory()).

import { escapeHtml } from "./html";

/** Shape returned by `get_friend_directory`; group `id` mirrors the LCU value. */
export interface FriendDirectory {
  groups: { id: unknown; name: string }[];
  friends: { puuid: string; name: string; groupName: string }[];
}

/**
 * Display label for a friend group. LCU's catch-all group is named
 * `**Default`; show it as 未分組. Other names pass through, trimmed.
 */
export function groupLabel(name: string): string {
  const trimmed = name.trim();
  return trimmed === "**Default" ? "未分組" : trimmed;
}

/**
 * Merge the last saved invite selection with what the picker currently
 * shows. Saved entries that are not in `shown` (friends of another account,
 * or the directory not loaded yet) stay selected; the ticked chips are
 * appended in `shown` order. The result is deduped, kept saved entries first.
 */
export function mergeSelection(saved: string[], shown: string[], selectedShown: string[]): string[] {
  const shownSet = new Set(shown);
  const selectedSet = new Set(selectedShown);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (v: string) => {
    if (!v || seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  for (const v of saved) if (!shownSet.has(v)) push(v);
  for (const v of shown) if (selectedSet.has(v)) push(v);
  return out;
}

/** Case-insensitive substring match of a friend name; a blank query matches everyone. */
export function friendMatchesQuery(name: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q === "" || name.toLowerCase().includes(q);
}

/**
 * Hide friend chips whose label does not match the query. Hidden chips keep
 * their "on" class, so ticked friends stay selected while filtered out.
 */
export function filterInviteFriends(query: string): void {
  document.querySelectorAll<HTMLElement>("#cfgInviteFriends button").forEach((b) => {
    b.hidden = !friendMatchesQuery(b.querySelector("span")?.textContent || "", query);
  });
}

/** Members per group name, from each friend's `groupName`. */
export function groupSizes(dir: FriendDirectory): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const f of dir.friends) sizes.set(f.groupName, (sizes.get(f.groupName) ?? 0) + 1);
  return sizes;
}

/**
 * Fill both lists in the invite sheet from the directory: one switch row per
 * group and per friend, pre-ticked when its value is in the saved list.
 * Friend names and puuids are user-controlled, so every dynamic string goes
 * through escapeHtml before hitting innerHTML.
 */
export function renderInvitePicker(dir: FriendDirectory, savedGroups: string[], savedPuuids: string[]): void {
  const groupsEl = document.getElementById("cfgInviteGroups");
  const friendsEl = document.getElementById("cfgInviteFriends");
  if (!groupsEl || !friendsEl) return;
  const sizes = groupSizes(dir);
  const row = (value: string, label: string, meta: string, on: boolean) =>
    `<button type="button" class="af-item${on ? " on" : ""}" data-v="${escapeHtml(value)}" aria-pressed="${on}">`
    + `<span>${escapeHtml(label)}${meta ? `<span class="meta">${escapeHtml(meta)}</span>` : ""}</span>`
    + `<span class="sw" aria-hidden="true"><input type="checkbox" tabindex="-1"${on ? " checked" : ""}><i></i></span></button>`;
  groupsEl.innerHTML = dir.groups
    .map((g) => row(g.name, groupLabel(g.name), `${sizes.get(g.name) ?? 0} 人`, savedGroups.includes(g.name)))
    .join("");
  friendsEl.innerHTML = dir.friends
    .map((f) => row(f.puuid, f.name, "", savedPuuids.includes(f.puuid)))
    .join("");
  const search = document.getElementById("inviteSearch") as HTMLInputElement | null;
  if (search) filterInviteFriends(search.value);
}
