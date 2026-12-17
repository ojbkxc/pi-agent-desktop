import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { StartupUpdateGate } from "@/components/StartupUpdateGate";
import { I18nProvider } from "@/hooks/useI18n";

export default function Home() {
  return (
    <Suspense>
      <I18nProvider>
        <StartupUpdateGate>
          <AppShell />
        </StartupUpdateGate>
      </I18nProvider>
    </Suspense>
  );
}
