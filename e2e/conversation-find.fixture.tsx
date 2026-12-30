import React, { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider, useI18n } from "../hooks/useI18n";
import { ConversationFind } from "../components/ConversationFind";
import { SessionTitleStrip } from "../components/AgentTeams/SessionTitleStrip";
function LocaleControl() { const { setLocale } = useI18n(); Object.assign(window, { fixtureSetLocale: setLocale }); return null; }

function Fixture() {
  const ref = useRef<HTMLDivElement>(null);
  const [scope, setScope] = useState("a");
  const [findSlot, setFindSlot] = useState<HTMLDivElement | null>(null);
  const [earlier, setEarlier] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [stream, setStream] = useState("");
  return <I18nProvider><LocaleControl/><div className="chat-window" style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
    <button onClick={() => setScope("b")}>Switch session</button>
    <button onClick={() => setStream(" streaming needle")}>Stream update</button>
    <button onClick={() => setStream(" unrelated update")}>Unrelated update</button>
    <SessionTitleStrip session={{id:scope,name:"Fixture conversation",firstMessage:"Title"}} scope="project" findSlotRef={setFindSlot}/>
    <ConversationFind triggerSlot={findSlot} contentRef={ref} scopeKey={scope} onReveal={() => {}} busy={false} hasEarlier={!earlier} onLoadEarlier={async () => setEarlier(true)} />
    <div className="chat-scroll-container" style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 20 }}><div ref={ref}>
      {earlier && <p>Earlier needle</p>}
      <p>Needle in <strong>bold text</strong> and needle again.</p>
      <p>Literal [a+b]. 中文内容</p>
      <p>breakstart<br />breakend</p>
      <ul><li>parentstart<ul><li>nested</li></ul>parentend</li></ul>
      <p>before<button>excluded</button>after</p>
      <button onClick={() => setExpanded(!expanded)}>Expand details</button>
      {expanded && <p>Expanded needle</p>}
      <div style={{ height: 1200 }} />
      <p>Last needle{stream}</p>
    </div></div>
    <textarea aria-label="Composer" defaultValue="needle in composer" />
    <div id="file-panel" tabIndex={0}>needle in workspace</div>
    <input aria-label="Outside" />
  </div></I18nProvider>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
