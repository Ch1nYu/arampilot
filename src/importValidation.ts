// Settings file format for 設定 → 匯出／匯入 JSON, kept free of DOM so it can be tested.
// The format is described in docs/config-format.md.

/** Tag written into every export, so a stray JSON file is not mistaken for one. */
export const CONFIG_EXPORT_FORMAT = "arampilot-config";
/**
 * Version of the export file shape. Bump it only for a change older builds
 * would misread; the backend upgrades older files on import (`normalize_config_json`).
 * Files without it (older exports, `config.json`, `backups/`) count as 1.
 */
export const CONFIG_SCHEMA_VERSION = 1;

/**
 * The export file: the config itself plus format fields at the top level.
 * Kept flat so older builds, which ignore unknown fields, can still import it.
 */
export function toExportFile<T extends object>(cfg: T, appVersion: string, now = new Date()): Record<string, unknown> {
  return {
    format: CONFIG_EXPORT_FORMAT,
    schema_version: CONFIG_SCHEMA_VERSION,
    app_version: appVersion,
    exported_at: now.toISOString(),
    ...cfg,
  };
}

/**
 * Why `raw` cannot be imported as an AppConfig, or null when it can. Accepts
 * this app's export / backup files; rejects lab files and anything that would
 * wipe the ranking or break later saves.
 */
export function validateImportedConfig(raw: unknown, tiers: string[], flags: string[]): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "不是設定檔格式（需要 JSON 物件）";
  const cfg = raw as Record<string, unknown>;
  if (cfg.format !== undefined && cfg.format !== CONFIG_EXPORT_FORMAT) return "不是 ARAMPilot 設定檔";
  const version = cfg.schema_version;
  if (version !== undefined) {
    if (!Number.isInteger(version) || (version as number) < 1) return "設定檔版本無效";
    if ((version as number) > CONFIG_SCHEMA_VERSION) {
      return `這份設定檔來自較新的 ARAMPilot（格式第 ${version} 版），請先更新 App 再匯入`;
    }
  }
  const profiles = [cfg.aram_profile, cfg.mayhem_profile].filter((p) => p !== undefined);
  if (profiles.length === 0) return "缺少英雄優先序（aram_profile）";
  if (profiles.some((p) => !Array.isArray(p))) return "英雄優先序格式無效";
  // Older exports carry a full aram_profile next to an empty mayhem_profile;
  // the app keeps the richer one, so only reject when every list is empty.
  if ((profiles as unknown[][]).every((p) => p.length === 0)) return "英雄優先序是空的";
  for (const profile of profiles as unknown[][]) {
    for (const item of profile) {
      if (!item || typeof item !== "object") return "英雄優先序內有無效項目";
      const p = item as Record<string, unknown>;
      if (!Number.isInteger(p.id) || (p.id as number) <= 0 || (p.id as number) >= 10000) return "英雄 id 無效";
      if (p.name !== undefined && typeof p.name !== "string") return `英雄 ${p.id} 的名稱無效`;
      if (p.tier !== undefined && !tiers.includes(p.tier as string)) return `英雄 ${p.id} 的階層無效`;
      if (p.flag !== undefined && !flags.includes(p.flag as string)) return `英雄 ${p.id} 的標記無效`;
      for (const key of ["elo", "matches", "secondary_spell"]) {
        if (p[key] !== undefined && p[key] !== null && !Number.isFinite(p[key])) return `英雄 ${p.id} 的 ${key} 無效`;
      }
    }
  }
  if (cfg.ranking_saves !== undefined && !Array.isArray(cfg.ranking_saves)) return "排序存檔格式無效";
  if (cfg.chat_messages !== undefined) {
    if (!Array.isArray(cfg.chat_messages) || cfg.chat_messages.some((m) => typeof m !== "string")) {
      return "換角發話訊息格式無效";
    }
  }
  return null;
}
