import { t } from "../../../i18n";
/** Turn analyzer error messages into a short headline + what to do (the analyzer's own text stays visible). */
export type ImportErrorKind = "token-expired" | "no-token" | "unreachable" | "no-lyrics" | "other";

export interface ExplainedError {
  kind: ImportErrorKind;
  title: string;
  /** offer "attach the downloaded MP3" */
  attach: boolean;
  /** offer "open Settings" (Suno token) */
  settings: boolean;
}

export function explainImportError(message: string | undefined, hasSunoLink: boolean): ExplainedError {
  const m = message ?? "";
  if (/sign-in has expired|token (is )?expired|answered 40[13]|refused the download/i.test(m))
    return { kind: "token-expired", title: t("ierr.tokenExpired"), attach: hasSunoLink, settings: true };
  if (/only gives the song audio to signed-in|needs? (your|a) suno token/i.test(m))
    return { kind: "no-token", title: t("ierr.noToken"), attach: hasSunoLink, settings: true };
  if (/can't reach suno|cannot reach suno|could not reach suno/i.test(m))
    return { kind: "unreachable", title: t("ierr.unreachable"), attach: hasSunoLink, settings: false };
  if (/^no lyrics/i.test(m)) return { kind: "no-lyrics", title: t("ierr.noLyrics"), attach: false, settings: false };
  return { kind: "other", title: "", attach: false, settings: false };
}
