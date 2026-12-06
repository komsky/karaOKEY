/**
 * Single switchboard for modules owned by other streams (all real now).
 */
export { platform, canImport } from "../platform";
export { getAudioEngine } from "../audio";
import { ratingTitle as rawRatingTitle } from "../score";
import { localizeRating } from "../i18n";
import { lazyScreen } from "./lazy";
/** rating title in the UI language */
export const ratingTitle = (total: number): string => localizeRating(rawRatingTitle(total));
export type { PlayerSetup } from "../stage";
// code-split: the stage (sing + results) and the editor are separate chunks (see ui/lazy.ts)
export const SingScreen = lazyScreen(() => import("../stage"), "SingScreen");
export const ResultsScreen = lazyScreen(() => import("../stage"), "ResultsScreen");
export const EditorScreen = lazyScreen(() => import("../editor"), "EditorScreen", false);
