/** Diagnostics UI (models, report, self-test). Mount `<SettingsDiagnostics />` in Settings, `<ImportHealth />` on Import. */
import { DiagnosticsCard } from "./DiagnosticsCard";
import { ModelsCard } from "./ModelsCard";

export { DiagnosticsCard } from "./DiagnosticsCard";
export { ModelsCard } from "./ModelsCard";
export { ImportHealth } from "./ImportHealth";

export function SettingsDiagnostics() {
  return (
    <>
      <ModelsCard />
      <DiagnosticsCard />
    </>
  );
}
