import { useState, type ReactNode } from "react";
import { platform } from "../deps";
import { useSettings } from "../../state/settings";
import { toast } from "../../state/toasts";
import { Badge, Button } from "../components";
import { IconCheck, IconLink } from "../Icons";
import { useT } from "../../i18n";
import { hasLongLivedSunoLogin, isSunoSignedIn, signInToSuno } from "./signin";
import "./suno.css";

/**
 * "Sign in to Suno" button / "Signed in to Suno" + Sign out, with the manual token field (children) folded away
 * under Advanced. Used by Settings and the setup wizard.
 */
export function SunoSignIn({ children }: { children?: ReactNode }) {
  const t = useT();
  const token = useSettings((s) => s.sunoToken);
  const setSetting = useSettings((s) => s.set);
  const [busy, setBusy] = useState(false);
  const signedIn = isSunoSignedIn(token);

  const signIn = async () => {
    setBusy(true);
    try {
      const res = await signInToSuno(platform, (v) => setSetting("sunoToken", v));
      if (res.ok) toast(t("set.sunoSignedIn"), "ok");
      else if (!res.cancelled) toast(t("set.sunoSignInFailed", { error: res.message }), "error");
    } finally {
      setBusy(false);
    }
  };
  const signOut = () => {
    setSetting("sunoToken", "");
    toast(t("set.sunoSignedOut"), "ok");
  };

  return (
    <div className="suno-signin">
      {signedIn ? (
        <div className="suno-signin__status">
          <Badge tone="ok">
            <IconCheck /> {t("set.sunoSignedIn")}
          </Badge>
          <Button variant="ghost" onClick={signOut}>
            {t("set.sunoSignOut")}
          </Button>
        </div>
      ) : (
        <div className="row">
          <Button variant="primary" icon={<IconLink />} disabled={busy} onClick={() => void signIn()}>
            {busy ? t("set.sunoSigningIn") : t("set.sunoSignIn")}
          </Button>
        </div>
      )}
      <small className="k-field__hint">
        {busy ? t("set.sunoWindowHint") : signedIn && !hasLongLivedSunoLogin(token) ? t("set.sunoShortLived") : t("set.sunoSignInHint")}
      </small>
      {children && (
        <details className="suno-signin__advanced">
          <summary>{t("set.sunoAdvanced")}</summary>
          {children}
        </details>
      )}
    </div>
  );
}
