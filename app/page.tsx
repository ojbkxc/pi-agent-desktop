import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { SyntheticV2DeveloperEntry } from "@/components/AgentTeams/SyntheticV2DeveloperEntry";
import { StartupUpdateGate } from "@/components/StartupUpdateGate";
import { I18nProvider } from "@/hooks/useI18n";

export default function Home() {
  return (
    <Suspense>
      <I18nProvider>
        <StartupUpdateGate>
          <AppShell />
          <SyntheticV2DeveloperEntry />
        </StartupUpdateGate>
      </I18nProvider>
    </Suspense>
  );
}
