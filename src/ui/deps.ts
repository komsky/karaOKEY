/**
 * Single switchboard for modules owned by other streams (all real now).
 */
export { platform } from "../platform";
export { getAudioEngine } from "../audio";
import { ratingTitle as rawRatingTitle } from "../score";
import { localizeRating } from "../i18n";
/** rating title in the UI language */
export const ratingTitle = (total: number): string => localizeRating(rawRatingTitle(total));
export { SingScreen, ResultsScreen } from "../stage";
export type { PlayerSetup } from "../stage";
export { EditorScreen } from "../editor";
