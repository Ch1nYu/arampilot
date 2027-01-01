import { invoke } from "@tauri-apps/api/core";
import { capturePreviousFocus, restorePreviousFocus, trapTabKey } from "./dialogs";
import { escapeHtml, img } from "./html";
import { isImeKey } from "./keyboard";
import { BUSY_TEXT, resultText, runSocial, toastResult, type PlayerIds, type SocialResult } from "./playerActions";

/* The two actions that must not happen by a slip: blocking asks again, reporting has a form.
   Both live on `body`, so the 2.5 s poll and overview redraws leave them alone. */

export interface DialogPlayer extends PlayerIds {
  name: string;
  championId: number;
  champion: string;
  gameId: number;
}

/** The client's own eight reasons and wording (zh_TW `trans-report-modal.json`, 2027-01-01). */
export const REPORT_CATEGORIES: [key: string, title: string, description: string][] = [
  ["LEAVING_AFK", "中離遊戲／跳離遊戲", "斷線，不主動參戰"],
  ["ASSISTING_ENEMY_TEAM", "蓄意破壞隊伍", "惡意送頭、干擾隊友或協助敵方隊伍"],
  ["THIRD_PARTY_TOOLS", "作弊", "使用腳本或使用未經准許的第三方程式"],
  ["RANK_MANIPULATION", "操分", "小號、代打、打假賽或刻意掉分"],
  ["BOTTING", "使用外掛機器人", "使用掛網或練等機器人，消極參戰或不當獲取進度"],
  ["VERBAL_ABUSE", "聊天/信號濫用", "霸凌、騷擾行為、威脅、仇恨言論或聊天室/信號洗頻"],
  ["COMMS_ABUSE_VOICE", "語音通訊言語暴力", "在隊伍語音中霸凌、騷擾行為、威脅，或發表仇恨言論"],
  ["INAPPROPRIATE_NAME", "冒犯他人的名稱", "不恰當或具攻擊性的帳號名稱、標籤或戰隊名稱"],
];
export const MAX_REPORT_CATEGORIES = 3;

let closeOpenDialog: (() => void) | null = null;

/** A solid box over a dimmed page. `[data-close]` and Escape close it. `pinned` stays above the scrolling body. */
function openDialog(title: string, player: DialogPlayer, body: string, footer: string, pinned = "") {
  closeOpenDialog?.();
  const previous = capturePreviousFocus();
  const who = [player.name, player.champion].filter(Boolean).join(" · ");
  const scrim = document.createElement("div");
  scrim.className = "ov-scrim";
  const box = document.createElement("div");
  box.className = "ov-float ov-dialog";
  box.tabIndex = -1;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", `${title}：${who}`);
  box.innerHTML = `<div class="ov-dlg-hd">${img(player.championId, player.champion)}<span><b>${title}</b><small>${escapeHtml(
    who,
  )}</small></span></div>${pinned}<div class="ov-dlg-bd">${body}</div><div class="ov-dlg-ft"><span class="ov-dlg-msg" role="status" data-status></span>${footer}</div>`;

  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    closeOpenDialog = null;
    scrim.remove();
    box.remove();
    document.removeEventListener("keydown", onKey, true);
    restorePreviousFocus(previous);
  };
  const onKey = (e: KeyboardEvent) => {
    // Captured first, so page shortcuts never fire underneath; typing still works.
    e.stopPropagation();
    if (isImeKey(e)) return;
    if (e.key === "Tab") trapTabKey(e, box);
    else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  box.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("[data-close]")) close();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(scrim);
  document.body.appendChild(box);
  closeOpenDialog = close;

  const status = box.querySelector<HTMLElement>("[data-status]")!;
  return {
    box,
    close,
    isOpen: () => open,
    say(text: string, failed = false) {
      status.textContent = text;
      status.classList.toggle("bad", failed);
    },
  };
}

type Dialog = ReturnType<typeof openDialog>;

/** Success closes the dialog and shows a toast; a failure stays next to the button that caused it. */
function settle(dialog: Dialog, result: SocialResult | null): boolean {
  if (!result) {
    dialog.say(BUSY_TEXT, true);
    return false;
  }
  if (result.ok || !dialog.isOpen()) {
    dialog.close();
    toastResult(result);
    return true;
  }
  dialog.say(resultText(result), true);
  return false;
}

export function openBlockDialog(player: DialogPlayer) {
  const dialog = openDialog(
    "封鎖玩家",
    player,
    `<p>確定要封鎖這位玩家嗎？</p><p class="soft">對方會從好友名單移除，之後不能傳訊息、加好友或邀請你。要解除封鎖，需到 LoL 客戶端操作。</p>`,
    `<button type="button" class="btn" data-close>取消</button><button type="button" class="btn danger" data-submit>封鎖</button>`,
  );
  const submit = dialog.box.querySelector<HTMLButtonElement>("[data-submit]")!;
  submit.addEventListener("click", async () => {
    if (submit.disabled) return;
    submit.disabled = true;
    dialog.say("正在封鎖…");
    const { puuid, summonerId, gameName, tagLine } = player;
    const result = await runSocial("block_player", { player: { puuid, summonerId, gameName, tagLine } });
    if (!settle(dialog, result)) submit.disabled = false;
  });
  dialog.box.querySelector<HTMLElement>("[data-close]")!.focus();
}

export async function openReportDialog(player: DialogPlayer) {
  const options = REPORT_CATEGORIES.map(
    ([key, title, description]) =>
      `<label class="ov-cat"><input type="checkbox" data-category="${key}"><span><b>${title}</b><small>${description}</small></span></label>`,
  ).join("");
  const dialog = openDialog(
    "檢舉玩家",
    player,
    `<fieldset data-form aria-labelledby="ov-report-reason"><div class="ov-cats">${options}</div><label class="ov-comment"><span>補充說明（選填）</span><textarea data-comment rows="3" maxlength="1000" placeholder="說明這場對戰中發生的事"></textarea></label></fieldset>`,
    `<button type="button" class="btn" data-close>取消</button><button type="button" class="btn primary" data-submit>送出檢舉</button>`,
    `<div class="ov-dlg-sub"><span id="ov-report-reason">原因（最多 ${MAX_REPORT_CATEGORIES} 項）</span><span data-count></span></div>`,
  );
  const { box } = dialog;
  const form = box.querySelector<HTMLFieldSetElement>("[data-form]")!;
  const inputs = [...box.querySelectorAll<HTMLInputElement>("[data-category]")];
  const comment = box.querySelector<HTMLTextAreaElement>("[data-comment]")!;
  const submit = box.querySelector<HTMLButtonElement>("[data-submit]")!;
  let step: "checking" | "ready" | "sending" | "reported" = "checking";

  const chosen = () => inputs.filter((i) => i.checked).map((i) => i.dataset.category!);
  const refresh = () => {
    const count = chosen().length;
    box.querySelector<HTMLElement>("[data-count]")!.textContent = `已選 ${count} / ${MAX_REPORT_CATEGORIES}`;
    inputs.forEach((i) => (i.disabled = !i.checked && count >= MAX_REPORT_CATEGORIES));
    form.disabled = step === "sending" || step === "reported";
    submit.disabled = step !== "ready" || count === 0;
  };
  inputs.forEach((i) => i.addEventListener("change", refresh));
  submit.addEventListener("click", async () => {
    const categories = chosen();
    if (step !== "ready" || !categories.length || categories.length > MAX_REPORT_CATEGORIES) return;
    step = "sending";
    refresh();
    dialog.say("正在送出…");
    const result = await runSocial("report_match_player", {
      gameId: player.gameId,
      offenderPuuid: player.puuid,
      categories,
      comment: comment.value ?? "",
    });
    if (settle(dialog, result)) return;
    step = "ready";
    refresh();
  });

  refresh();
  dialog.say("正在確認這場有沒有檢舉過…");
  inputs[0].focus();
  try {
    const reported = await invoke<string[]>("get_reported_players", { gameId: player.gameId });
    if (reported.includes(player.puuid)) {
      step = "reported";
      dialog.say("本場已檢舉過此玩家");
      const closeButton = box.querySelector<HTMLElement>("[data-close]")!;
      closeButton.textContent = "關閉";
      if (dialog.isOpen()) closeButton.focus();
    } else {
      step = "ready";
      dialog.say("");
    }
  } catch (e) {
    // The backend checks again before it sends, so the form stays usable.
    const failure = e as Partial<SocialResult> | string;
    step = "ready";
    dialog.say(typeof failure === "object" && failure?.message ? resultText(failure as SocialResult) : "無法確認有沒有檢舉過", true);
  }
  refresh();
}
