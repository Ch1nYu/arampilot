import type { ModeSettings, TierChampion } from "./types";
import type { RankingSave } from "./rankingSaves";
import { defaultModeSettings } from "./modeSettings";
import type { AutomationMode } from "./automationPage";
import { createDefaultRoster } from "./tiers";
import type { ChampionStat } from "./championStats";

/** State shared by several feature areas. Feature-private state stays in its own module. */
export const state: {
  /** Independent automation settings. The champion roster and its weights are shared. */
  modeSettings: Record<AutomationMode, ModeSettings>;
  /** Mode of the live queue, independent of the automation editor. */
  liveMode: AutomationMode;
  /** Champion roster with tier, flag and secondary spell; this is the working ranking. */
  profileList: TierChampion[];
  /** Every named 排序存檔; each one stores its own last manual save in `items`. */
  rankingSaves: RankingSave[];
  /** Id of the save the bar currently treats as active. */
  activeRankingSave: string;
  /** Whether the LCU client is connected; drives the connection pill and phase labels. */
  isLcuConnected: boolean;
  /** Last gameflow phase seen, compared against the new one to detect a change. */
  lastKnownPhase: string;
  /** Puuid of the logged-in account; empty while unknown (client closed). */
  activePuuid: string;
  /** This account's results per champion id, from the local match history. */
  championStats: Map<number, ChampionStat>;
} = {
  modeSettings: { aram: defaultModeSettings(), mayhem: defaultModeSettings() },
  liveMode: "aram",
  profileList: createDefaultRoster(),
  rankingSaves: [],
  activeRankingSave: "",
  isLcuConnected: false,
  lastKnownPhase: "",
  activePuuid: "",
  championStats: new Map(),
};
