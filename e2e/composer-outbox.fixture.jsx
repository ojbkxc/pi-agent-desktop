import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatInput } from '../components/ChatInput';
import { I18nProvider } from '../hooks/useI18n';

function Fixture() {
  const input = useRef(null);
  const [streaming, setStreaming] = useState(true);
  const [stateReady, setStateReady] = useState(false);
  const [stateError, setStateError] = useState(null);
  const stateRevision = useRef(0);
  const [pending, setPending] = useState([]);
  const [queueMode, setQueueMode] = useState("followup");
  const refresh = async () => {
    const revision = ++stateRevision.current;
    try {
      const response = await fetch('/state');
      const state = await response.json();
      if (!response.ok || typeof state.isStreaming !== 'boolean' || !Array.isArray(state.queuedMessages?.pending)) {
        throw Error(`Invalid fixture state: HTTP ${response.status} ${state.error ?? ''}`);
      }
      if (revision !== stateRevision.current) return;
      setStreaming(state.isStreaming); setPending(state.queuedMessages.pending);
      setStateReady(true);
    } catch (error) {
      // Fail the fixture visibly, never interpret a failed state read as idle.
      setStateError(String(error));
      throw error;
    }
  };
  const command = async body => {
    const response = await fetch('/command', { method: 'POST', body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    await refresh();
    return result.data;
  };
  useEffect(() => {
    const events = new EventSource('/events');
    events.onmessage = () => void refresh().catch(error => { throw error; });
    void refresh().catch(error => { throw error; });
    return () => events.close();
  }, []);
  window.__fixture = { command, refresh, setQueueMode, finish: () => fetch('/finish', { method: 'POST' }).then(refresh) };
  return <I18nProvider><main data-state-ready={stateReady} style={{ maxWidth: 860, margin: 'auto', paddingTop: 120 }}>
    {stateError && <p role="alert" data-fixture-state-error>{stateError}</p>}
    <div style={{ height: 160, padding: '0 32px', color: 'var(--text-dim)', fontSize: 14 }}>正在处理当前任务…</div>
    <ChatInput ref={input} draftKey="outbox-fixture" isStreaming={streaming} onAbort={() => void command({ type: 'abort' })}
      onSend={(message, images) => void command({ type: 'prompt', message, images })}
      onFollowUp={queueMode === 'followup' ? (message, images) => void command({ type: 'queue_composer', message, images: images?.map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType })) }) : undefined}
      onSteer={queueMode === 'none' ? undefined : queueMode === 'steer' ? (message) => void command({ type: 'steer', message }) : (message) => { throw Error('Ordinary send must never steer: ' + message); }}
      queuedMessages={{ steering: [], followUp: [], pending }}
      onQueuedMessageAction={async (id, action) => {
        const { item } = await command({ type: action === 'send' ? 'send_composer_message' : 'take_composer_message', id });
        if (action === 'edit' && item) input.current.restoreSubmission(item.message, item.images, 'outbox-fixture');
      }}
      thinkingLevel="high" onThinkingLevelChange={() => {}} onToolPresetChange={() => {}} toolPreset="configured"
      model={{ provider: 'fixture', modelId: 'fixture-model' }} modelList={[{ id: 'fixture-model', name: 'Fixture model', provider: 'fixture' }]}
    />
  </main></I18nProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
