// Shared ARAM/Mayhem mode settings: defaults, config normalization and the
// mirrored-profile pick. Pure data, no DOM and no tauri.

import { DEFAULT_SECONDARY_SPELL_ID, isSupportedSecondarySpell } from "./spells";
import type { ModeSettings, ProfileItemConfig } from "./types";

export function defaultModeSettings(): ModeSettings {
  return {
    auto_card_select: true,
    card_select_delay_sec: 1.5,
    card_select_strategy: "highest_score",
    auto_card_execute: false,
    auto_bench_swap: true,
    auto_bench_execute: false,
    bench_diff_threshold: 10,
    lock_stop_bench: true,
    stop_bench_remaining_sec: 5,
    auto_trade: true,
    trade_accept_diff: 10,
    trade_reject_tiers: ["本命"],
    friend_trade_policy: "manual",
    default_secondary_spell: DEFAULT_SECONDARY_SPELL_ID,
  };
}

/** Auto-accept queue categories (same ids as `modes.rs`), in display order. */
export const ACCEPT_MODE_OPTIONS = ["aram", "mayhem", "normal", "arena", "other"];

const LEGACY_ACCEPT_MODES: Record<string, string[]> = {
  ARAM: ["aram"],
  Mayhem: ["mayhem"],
  "其他": ["normal", "arena", "other"],
};

export const REJECT_TIER_VALUES: Record<string, string[]> = {
  "本命": ["本命"],
  "本命愛角": ["本命", "愛角"],
  "": [],
};

export function rejectTiersToValue(tiers: string[]): string {
  const top = tiers.includes("本命");
  const love = tiers.includes("愛角");
  if (top && love) return "本命愛角";
  return top ? "本命" : "";
}

/**
 * Mirror of `modes::normalize_accept_modes`: new ids win when any are
 * present, otherwise legacy ARAM / Mayhem / 其他 migrate. Ranked and custom
 * are never kept; an empty result means aram + mayhem.
 */
export function normalizeAcceptModes(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
  const hasNew = raw.some((m) => ACCEPT_MODE_OPTIONS.includes(m) || m === "ranked" || m === "custom");
  const picked = new Set(hasNew ? raw : raw.flatMap((m) => LEGACY_ACCEPT_MODES[m] ?? []));
  const list = ACCEPT_MODE_OPTIONS.filter((m) => picked.has(m));
  return list.length > 0 ? list : ["aram", "mayhem"];
}

/** `feature_mode_overrides` keys (mirror of `modes::OVERRIDE_*`). */
export type ModeRow = "auto_accept" | "minimize_client" | "auto_honor_party" | "auto_play_again" | "auto_start_queue";

/** Modes each row can pick (mirror of `modes::override_supported`). */
export const ROW_SUPPORTED: Record<ModeRow, string[]> = {
  auto_accept: ACCEPT_MODE_OPTIONS,
  minimize_client: ACCEPT_MODE_OPTIONS,
  auto_play_again: ACCEPT_MODE_OPTIONS,
  auto_honor_party: ["aram", "mayhem", "normal", "arena"],
  auto_start_queue: ["aram", "mayhem", "normal", "arena"],
};

export const MODE_ROWS = Object.keys(ROW_SUPPORTED) as ModeRow[];

export type ModeOverrides = Partial<Record<ModeRow, string[]>>;

export interface ModeScopeState {
  mode_scope: string[];
  feature_mode_overrides: ModeOverrides;
}

const isModeRow = (key: string): key is ModeRow => key in ROW_SUPPORTED;

/** Category ids in display order, deduped; ranked, custom and legacy names drop out. */
export function normalizeModeList(value: unknown, supported: string[] = ACCEPT_MODE_OPTIONS): string[] {
  const raw = Array.isArray(value) ? value : [];
  return supported.filter((m) => raw.includes(m));
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((m, i) => m === b[i]);

/** Drop unknown rows and overrides that are empty or equal the global scope (mirror of `sanitize_mode_fields`). */
export function normalizeOverrides(value: unknown, scope: string[]): ModeOverrides {
  const out: ModeOverrides = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    if (!isModeRow(key)) continue;
    const supported = ROW_SUPPORTED[key];
    const clean = normalizeModeList(list, supported);
    if (clean.length > 0 && !sameList(clean, normalizeModeList(scope, supported))) out[key] = clean;
  }
  return out;
}

/**
 * Mirror of `modes::migrate_mode_fields` plus sanitize: a config without
 * `mode_scope` gets ARAM + Mayhem, and a different legacy `accept_modes`
 * becomes the auto-accept override.
 */
export function normalizeModeScope(cfg: { mode_scope?: unknown; feature_mode_overrides?: unknown; accept_modes?: unknown }): ModeScopeState {
  if (!Array.isArray(cfg.mode_scope)) {
    const scope = ["aram", "mayhem"];
    const raw = cfg.feature_mode_overrides && typeof cfg.feature_mode_overrides === "object"
      ? { ...(cfg.feature_mode_overrides as Record<string, unknown>) }
      : {};
    if (!("auto_accept" in raw)) raw.auto_accept = normalizeAcceptModes(cfg.accept_modes);
    return { mode_scope: scope, feature_mode_overrides: normalizeOverrides(raw, scope) };
  }
  const scope = normalizeModeList(cfg.mode_scope);
  return { mode_scope: scope, feature_mode_overrides: normalizeOverrides(cfg.feature_mode_overrides, scope) };
}

/** Modes a row runs in: its override, else the global scope, within what the row supports. */
export function rowModes(state: ModeScopeState, row: ModeRow): string[] {
  return normalizeModeList(state.feature_mode_overrides[row] ?? state.mode_scope, ROW_SUPPORTED[row]);
}

/** Toggle one chip of a row; an override that ends empty or equal to the global scope is removed. */
export function toggleRowMode(state: ModeScopeState, row: ModeRow, mode: string): ModeOverrides {
  if (!ROW_SUPPORTED[row].includes(mode)) return state.feature_mode_overrides;
  const current = rowModes(state, row);
  const next = current.includes(mode) ? current.filter((m) => m !== mode) : [...current, mode];
  return normalizeOverrides({ ...state.feature_mode_overrides, [row]: next }, state.mode_scope);
}

/** Toggle one global chip; overrides that now equal the global scope are removed. */
export function toggleScopeMode(state: ModeScopeState, mode: string): ModeScopeState {
  if (!ACCEPT_MODE_OPTIONS.includes(mode)) return state;
  const raw = state.mode_scope.includes(mode)
    ? state.mode_scope.filter((m) => m !== mode)
    : [...state.mode_scope, mode];
  const scope = normalizeModeList(raw);
  return { mode_scope: scope, feature_mode_overrides: normalizeOverrides(state.feature_mode_overrides, scope) };
}

export function pickBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function pickNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function pickString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

export function normalizeModeSettings(src: ModeSettings | undefined): ModeSettings {
  const d = defaultModeSettings();
  const s = (src && typeof src === "object" ? src : {}) as Partial<ModeSettings>;
  return {
    auto_card_select: pickBool(s.auto_card_select, d.auto_card_select),
    card_select_delay_sec: pickNumber(s.card_select_delay_sec, d.card_select_delay_sec),
    card_select_strategy: pickString(s.card_select_strategy, d.card_select_strategy),
    auto_card_execute: pickBool(s.auto_card_execute, d.auto_card_execute),
    auto_bench_swap: pickBool(s.auto_bench_swap, d.auto_bench_swap),
    auto_bench_execute: pickBool(s.auto_bench_execute, d.auto_bench_execute),
    bench_diff_threshold: pickNumber(s.bench_diff_threshold, d.bench_diff_threshold),
    lock_stop_bench: pickBool(s.lock_stop_bench, d.lock_stop_bench),
    stop_bench_remaining_sec: pickNumber(s.stop_bench_remaining_sec, d.stop_bench_remaining_sec),
    auto_trade: pickBool(s.auto_trade, d.auto_trade),
    trade_accept_diff: pickNumber(s.trade_accept_diff, d.trade_accept_diff),
    trade_reject_tiers: Array.isArray(s.trade_reject_tiers)
      ? s.trade_reject_tiers.filter((x): x is string => typeof x === "string")
      : [...d.trade_reject_tiers],
    friend_trade_policy: pickString(s.friend_trade_policy, d.friend_trade_policy),
    default_secondary_spell: isSupportedSecondarySpell(s.default_secondary_spell)
      ? s.default_secondary_spell
      : d.default_secondary_spell,
  };
}

/** Pick the richer of the two mirrored profiles (classified count first, then 本命 count). */
export function richerProfile(aram: ProfileItemConfig[], mayhem: ProfileItemConfig[]): ProfileItemConfig[] {
  const classified = (list: ProfileItemConfig[]) => list.filter((p) => p.tier !== "未分類").length;
  const mainPicks = (list: ProfileItemConfig[]) => list.filter((p) => p.tier === "本命").length;
  const mayhemClassified = classified(mayhem);
  const aramClassified = classified(aram);
  if (mayhemClassified !== aramClassified) return mayhemClassified > aramClassified ? mayhem : aram;
  if (mayhem.length === 0) return aram;
  return mainPicks(mayhem) > mainPicks(aram) ? mayhem : aram;
}
