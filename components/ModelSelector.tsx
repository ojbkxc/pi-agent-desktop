"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { isImeComposing } from "@/lib/ime";
import { SelectorRow } from "./SelectorRow";
import { fitModelSelectorMenu, type ModelSelectorGeometry } from "@/lib/model-selector-placement";

export interface ModelSelectorOption {
  provider: string;
  /** The provider's display name (DeepSeek, not deepseek); the id when it has none (M4). */
  providerName?: string;
  modelId: string;
  name: string;
}

interface ModelSelectorProps {
  options: ModelSelectorOption[];
  value?: { provider: string; modelId: string } | null;
  onChange: (provider: string, modelId: string) => void;
  onClear?: () => void;
  emptyLabel?: string;
  selectedLabel?: string;
  disabled?: boolean;
  busy?: boolean;
  isAutoSelection?: boolean;
  ariaLabel?: string;
  variant?: "toolbar" | "field";
  placement?: "up" | "auto";
  /** The model new sessions start with; its row gets a filled star. */
  defaultValue?: { provider: string; modelId: string } | null;
  /** Shows a star on every row that saves it as the default. */
  onSetDefault?: (provider: string, modelId: string) => void;
}

const MODEL_FILTER_THRESHOLD = 8;
const MODEL_OPTION_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareModelOptions(a: ModelSelectorOption, b: ModelSelectorOption): number {
  return MODEL_OPTION_COLLATOR.compare(a.name || a.modelId, b.name || b.modelId)
    || MODEL_OPTION_COLLATOR.compare(a.provider, b.provider)
    || MODEL_OPTION_COLLATOR.compare(a.modelId, b.modelId);
}

export function filterModelOptions(options: ModelSelectorOption[], query: string): ModelSelectorOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return options;

  return options.filter((option) => (
    // Name, id, the provider's name and id, and provider/modelId all match (upstream #1308, #1514).
    `${option.name} ${option.modelId} ${option.provider} ${option.providerName ?? ""} ${option.provider}/${option.modelId}`
      .toLocaleLowerCase()
      .includes(normalizedQuery)
  ));
}

function readModelSelectorGeometry(trigger:HTMLButtonElement):ModelSelectorGeometry {
  const {top,right,bottom,left,width}=trigger.getBoundingClientRect();
  const visual=window.visualViewport;
  return {anchor:{top,right,bottom,left,width},viewport:{left:visual?.offsetLeft??0,top:visual?.offsetTop??0,
    width:visual?.width??window.innerWidth,height:visual?.height??window.innerHeight,layoutHeight:window.innerHeight}};
}

export function ModelSelector({
  options,
  value,
  onChange,
  onClear,
  emptyLabel,
  selectedLabel,
  disabled = false,
  busy = false,
  isAutoSelection = false,
  ariaLabel,
  variant = "toolbar",
  placement = "up",
  defaultValue,
  onSetDefault,
}: ModelSelectorProps) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const focusOnOpen = useRef<"selection" | "last" | null>(null);
  const returnFocus = useRef(false);
  const pointerType = useRef<string | null>(null);
  const panelId = useId();
  const currentNameId = useId();
  const [open, setOpen] = useState(false);
  const [openedByTouch,setOpenedByTouch] = useState(false);
  const [geometry, setGeometry] = useState<ModelSelectorGeometry | null>(null);
  const [filter, setFilter] = useState("");
  const locked = disabled || busy;
  const sortedOptions = useMemo(() => [...options].sort(compareModelOptions), [options]);
  const names = useMemo(() => {
    const index = new Map<string,ModelSelectorOption[]>();
    for(const option of sortedOptions){
      const key=(option.name||option.modelId).toLocaleLowerCase();
      const group=index.get(key);if(group)group.push(option);else index.set(key,[option]);
    }
    return index;
  },[sortedOptions]);
  const peersOf = (option:ModelSelectorOption) => names.get((option.name||option.modelId).toLocaleLowerCase())??[];
  const rowLabel = (option:ModelSelectorOption) => peersOf(option).some(peer=>peer.provider===option.provider&&peer.modelId!==option.modelId)
    ? `${option.name||option.modelId} · ${option.modelId}` : option.name||option.modelId;
  const filteredOptions = filterModelOptions(sortedOptions, filter);
  const showFilter = sortedOptions.length > MODEL_FILTER_THRESHOLD;
  const modelsByProvider: { provider: string; label: string; options: ModelSelectorOption[] }[] = [];

  for (const option of filteredOptions) {
    const group = modelsByProvider.find((item) => item.provider === option.provider);
    if (group) group.options.push(option);
    else modelsByProvider.push({ provider: option.provider, label: option.providerName || option.provider, options: [option] });
  }

  // d5-33：空态与提示走 i18n（三语键 models.selectModel / models.noModels /
  // models.noAvailableModels / models.switchingModel / models.changeModel）。
  // chip 空态与 tooltip 空态历史上是两个字符串（No models / No available models），
  // 拆两键保持原行为；调用方传的 emptyLabel/selectedLabel 仍优先。
  const currentOption=value?sortedOptions.find(option=>option.modelId===value.modelId&&option.provider===value.provider):undefined;
  const currentName = selectedLabel ?? (value ? currentOption?.name ?? value.modelId
    : emptyLabel ?? (sortedOptions.length > 0 ? t("models.selectModel") : t("models.noModels")));
  const currentDisplayName=(() => {
    if(selectedLabel||!currentOption)return currentName;
    const peers=peersOf(currentOption);
    if(peers.length<2)return currentName;
    // Two configured providers can report the same friendly model name. Keep
    // the current chip meaningful even after switching between those aliases.
    const providerLabel=currentOption.providerName||currentOption.provider;
    const provider=peers.some(peer=>peer.provider!==currentOption.provider&&(peer.providerName||peer.provider)===providerLabel)?currentOption.provider:providerLabel;
    return `${rowLabel(currentOption)} · ${provider}`;
  })();
  const buttonTitle = busy
    ? t("models.switchingModel")
    : locked
      ? currentName
      : sortedOptions.length > 0 || onClear
        ? t("models.changeModel")
        : t("models.noAvailableModels");

  const close = useCallback((restore:boolean) => {
    returnFocus.current=restore;
    focusOnOpen.current=null;
    setOpen(false);
    setFilter("");
  },[]);
  const openMenu = (focus:typeof focusOnOpen.current,touch=false) => {
    if(locked||!triggerRef.current) return;
    returnFocus.current=false;
    focusOnOpen.current=focus;
    setOpenedByTouch(touch);
    setGeometry(readModelSelectorGeometry(triggerRef.current));
    setOpen(true);
  };
  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !panelRef.current?.contains(event.target as Node)) {
        if(panelRef.current) close(false);
        else returnFocus.current=false;
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    return () => document.removeEventListener("mousedown", handleOutsideClick);
  }, [close]);

  useEffect(() => {
    if (!locked || !open) return;
    close(Boolean(panelRef.current?.contains(document.activeElement)));
  }, [locked,open,close]);

  useLayoutEffect(()=>{
    if(!open) return;
    const trigger=triggerRef.current;
    if(!trigger) return;
    const sync=()=>{
      if(!trigger.isConnected||!trigger.getClientRects().length){close(false);return;}
      const next=readModelSelectorGeometry(trigger);
      setGeometry(previous=>previous&&JSON.stringify(previous)===JSON.stringify(next)?previous:next);
    };
    sync();
    window.addEventListener("resize",sync);
    window.addEventListener("scroll",sync,true);
    const visual=window.visualViewport;
    visual?.addEventListener("resize",sync);
    visual?.addEventListener("scroll",sync);
    const observer=typeof ResizeObserver!=="undefined"?new ResizeObserver(sync):null;
    observer?.observe(trigger);
    return ()=>{
      window.removeEventListener("resize",sync);window.removeEventListener("scroll",sync,true);
      visual?.removeEventListener("resize",sync);visual?.removeEventListener("scroll",sync);
      observer?.disconnect();
    };
  },[open,close]);

  // Portal options are not adjacent to the trigger in DOM order. Keyboard
  // opening focuses a real option (or the desktop filter), never the mobile
  // text input. A touch opening leaves the keyboard closed.
  useLayoutEffect(()=>{
    if(!open||!focusOnOpen.current) return;
    const intent=focusOnOpen.current;focusOnOpen.current=null;
    if(showFilter&&!isMobile&&!openedByTouch){filterRef.current?.focus({preventScroll:true});return;}
    const choices=Array.from(panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')??[]);
    const choice=intent==="last"?choices.at(-1):choices.find(button=>button.getAttribute("aria-selected")==="true")??choices[0];
    if(choice)choice.focus();else triggerRef.current?.focus({preventScroll:true});
  },[open,showFilter,isMobile,openedByTouch]);

  // Closing removes the portaled focused node. Switching can temporarily
  // disable the real trigger, so defer the restoration until it unlocks. Do
  // not steal focus if the user moved to another control in the meantime.
  useLayoutEffect(()=>{
    if(open||!returnFocus.current)return;
    const trigger=triggerRef.current,active=document.activeElement;
    if(active&&active!==document.body&&active!==trigger){returnFocus.current=false;return;}
    if(locked||!trigger||trigger.disabled)return;
    returnFocus.current=false;
    trigger.focus({preventScroll:true});
  },[open,locked]);

  const handleKeys=(event:KeyboardEvent<HTMLDivElement>)=>{
    if(event.defaultPrevented||isImeComposing(event))return;
    const target=event.target;
    if(!open){
      if(target===triggerRef.current&&(event.key==="ArrowDown"||event.key==="ArrowUp")&&!locked){
        event.preventDefault();event.stopPropagation();openMenu(event.key==="ArrowUp"?"last":"selection");
      }
      return;
    }
    if(event.key==="Escape"){
      event.preventDefault();event.stopPropagation();close(true);return;
    }
    const optionsInPanel=Array.from(panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')??[]);
    const inFilter=target===filterRef.current;
    if(event.key==="Tab"){
      const focusables=Array.from(panelRef.current?.querySelectorAll<HTMLElement>('input:not(:disabled),button:not(:disabled)')??[]);
      const index=focusables.indexOf(target as HTMLElement);
      if(target===triggerRef.current&&event.shiftKey){close(false);return;}
      const next=event.shiftKey?focusables[index-1]:focusables[index+1];
      event.preventDefault();event.stopPropagation();
      if(next)next.focus();else close(true);
      return;
    }
    if(inFilter&&event.key==="Enter"){
      event.preventDefault();event.stopPropagation();optionsInPanel[0]?.focus();return;
    }
    if(inFilter&&(event.key==="Home"||event.key==="End"))return;
    if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
    const row=target instanceof Element?target.closest(".app-option-row")?.querySelector<HTMLButtonElement>('[role="option"]'):null;
    const index=optionsInPanel.indexOf(row??target as HTMLButtonElement);
    let next:HTMLButtonElement|undefined;
    switch(event.key){
      case "ArrowDown":
        next=index<0?(filter.trim()?optionsInPanel[0]:optionsInPanel.find(button=>button.getAttribute("aria-selected")==="true")??optionsInPanel[0]):optionsInPanel[Math.min(index+1,optionsInPanel.length-1)];break;
      case "ArrowUp":
        if(index===0&&filterRef.current){event.preventDefault();event.stopPropagation();filterRef.current.focus();return;}
        next=index<0?optionsInPanel.at(-1):optionsInPanel[Math.max(index-1,0)];break;
      case "Home":next=optionsInPanel[0];break;
      case "End":next=optionsInPanel.at(-1);break;
      default:return;
    }
    if(next){event.preventDefault();event.stopPropagation();next.focus();}
  };

  // The composer toolbar draws every control icon at 14px; the form field keeps its smaller glyph.
  const chipIconSize = variant === "field" ? 11 : 14;

  const buttonStyle: CSSProperties = variant === "field"
    ? {
        display: "flex",
        alignItems: "center",
        gap: 7,
        width: "100%",
        minWidth: 0,
        height: 34,
        padding: "0 9px",
        overflow: "hidden",
        border: "var(--hairline) solid var(--border)",
        borderRadius: "var(--radius-sm)",
        background: locked ? "var(--bg-panel)" : "var(--bg)",
        color: locked ? "var(--text-dim)" : "var(--text)",
        cursor: locked ? "default" : "pointer",
        fontSize: "var(--fs-caption)",
        textAlign: "left",
      }
    : {
        display: "flex",
        alignItems: "center",
        justifyContent: isMobile ? "flex-start" : undefined,
        gap: 6,
        width: isMobile ? "100%" : undefined,
        maxWidth: isMobile ? "100%" : 220,
        height: isMobile ? 44 : 32,
        textAlign: isMobile ? "start" : undefined,
        padding: isMobile ? "8px 10px" : "8px 12px",
        overflow: "hidden",
        border: isMobile ? "var(--hairline) solid var(--border)" : "none",
        borderRadius: "var(--radius-md)",
        background: open ? "var(--bg-hover)" : "none",
        color: "var(--text-muted)",
        cursor: locked ? "not-allowed" : "pointer",
        fontSize: "var(--fs-caption)",
        opacity: locked ? 0.5 : 1,
        transition: "background var(--dur-fast) var(--ease-native), color var(--dur-fast) var(--ease-native)",
      };

  const choose = (option: ModelSelectorOption) => {
    const active = option.modelId === value?.modelId && option.provider === value?.provider;
    if(locked)return;
    close(true);
    if (!active || isAutoSelection) onChange(option.provider, option.modelId);
  };

  const saveDefault = (option: ModelSelectorOption) => {
    if(!locked)onSetDefault?.(option.provider, option.modelId);
  };

  return (
    <div
      ref={rootRef}
      className={`model-selector is-${variant}${locked ? " is-disabled" : ""}`}
      style={{ position: "relative", width: variant === "field" || isMobile ? "100%" : undefined, minWidth: 0, flex: variant === "toolbar" && isMobile ? "1 1 auto" : undefined }}
      onKeyDown={handleKeys}
      onBlur={(event)=>{
        const next=event.relatedTarget;
        if(open&&next&&!rootRef.current?.contains(next)&&!panelRef.current?.contains(next)) close(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel ?? buttonTitle}
        aria-describedby={currentNameId}
        aria-controls={open?panelId:undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-busy={busy || undefined}
        disabled={locked}
        title={buttonTitle}
        style={buttonStyle}
        onPointerDown={event=>{pointerType.current=event.pointerType;}}
        onClick={(event) => {
          const touch=event.detail!==0&&pointerType.current==="touch";
          pointerType.current=null;
          if(open)close(true);else openMenu("selection",touch);
        }}
        onMouseEnter={(event) => {
          if (locked) return;
          event.currentTarget.style.background = "var(--bg-hover)";
          event.currentTarget.style.color = "var(--text)";
        }}
        onMouseLeave={(event) => {
          if (locked) {
            event.currentTarget.style.background = variant === "field" ? "var(--bg-panel)" : "none";
            event.currentTarget.style.color = variant === "field" ? "var(--text-dim)" : "var(--text-muted)";
            return;
          }
          event.currentTarget.style.background = open ? "var(--bg-hover)" : variant === "field" ? "var(--bg)" : "none";
          event.currentTarget.style.color = variant === "field" ? "var(--text)" : "var(--text-muted)";
        }}
      >
        {busy ? (
          <svg width={chipIconSize} height={chipIconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite", flexShrink: 0 }} aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          </svg>
        ) : (
          <svg width={chipIconSize} height={chipIconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={variant === "field" ? 2 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
            <rect x="4" y="4" width="16" height="16" rx="2" />
            <rect x="9" y="9" width="6" height="6" />
            <line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" />
            <line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" />
            <line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" />
            <line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" />
          </svg>
        )}
        <span id={currentNameId} title={value ? `${currentName} · ${value.provider}/${value.modelId}` : currentName} style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{currentDisplayName}</span>
        {(variant === "field" || isMobile) && (
          <svg data-model-selector-chevron width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)" }}>
            <polyline points="6 9 12 15 18 9" />
          </svg>
        )}
      </button>

      {open && geometry && (() => {
        const position = fitModelSelectorMenu(geometry, placement, isMobile);

        return createPortal(
          // Portaled to <body>: the Settings surface keeps an identity transform
          // from its entry animation (`animation ... both`), which makes every
          // fixed descendant use the dialog as its containing block while this
          // panel's coordinates come from getBoundingClientRect(). Without the
          // portal it is offset by the dialog's corner and clipped by its
          // overflow — and only for users who do not run reduced motion.
          <div
            ref={panelRef}
            id={panelId}
            data-model-selector-popup
            className="native-popover app-menu"
            role="listbox"
            aria-label={ariaLabel ?? t("models.selectModel")}
            style={{
              position: "fixed",
              ...position,
              boxSizing: "border-box",
              zIndex: 500,
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              border: "var(--hairline) solid var(--border)",
              borderRadius: "var(--radius-md)",
              background: "var(--bg)",
              boxShadow: "var(--shadow-popover)",
            }}
          >
            {showFilter && (
              <div style={{ flexShrink: 0, padding: "6px 8px", borderBottom: "var(--hairline) solid var(--border)" }}>
                <input
                  ref={filterRef}
                  className="model-selector-filter-input"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder={t("chat.filterModels")}
                  aria-label={t("chat.filterModels")}
                  // The layout effect focuses this only after the portal ref
                  // exists, and only for non-touch desktop opening. Native
                  // autofocus can blur a trigger before its portal is attached.
                  autoComplete="off"
                  spellCheck={false}
                  style={{
                    boxSizing: "border-box",
                    width: "100%",
                    minWidth: 0,
                    minHeight: isMobile ? 44 : undefined,
                    padding: "5px 8px",
                    border: "var(--hairline) solid var(--border)",
                    borderRadius: "var(--radius-sm)",
                    outline: "none",
                    background: "var(--bg)",
                    color: "var(--text)",
                    fontFamily: "var(--font-mono)",
                  }}
                />
              </div>
            )}
            <div className="app-menu-list">
              {onClear && !filter.trim() && (
                <SelectorRow active={!value} gutter={Boolean(onSetDefault)} onSelect={() => {
                  if(locked)return;
                  close(true);
                  onClear();
                }}>
                  <OptionLabel label={emptyLabel ?? "Default"} />
                </SelectorRow>
              )}
              {modelsByProvider.length === 0 ? (
                <div style={{ padding: "8px 12px", color: "var(--text-dim)", fontSize: "var(--fs-caption)", whiteSpace: "nowrap" }}>
                  {filter.trim() ? t("chat.noMatchingModels") : t("models.noAvailableModels")}
                </div>
              ) : modelsByProvider.map((group, index) => (
                <div key={group.provider}>
                  {modelsByProvider.length > 1 && (
                    <div style={{ padding: "6px 12px 4px", borderTop: index > 0 || onClear ? "1px solid var(--border)" : "none", color: "var(--text-dim)", fontSize: "var(--fs-micro)", fontWeight: "var(--fw-semibold)", letterSpacing: 0 }}>
                      {group.label}
                    </div>
                  )}
                  {group.options.map((option) => {
                    return (
                      <SelectorRow
                        key={`${option.provider}:${option.modelId}`}
                        active={option.modelId === value?.modelId && option.provider === value?.provider}
                        onSelect={() => choose(option)}
                        star={onSetDefault ? {
                          isDefault: option.modelId === defaultValue?.modelId && option.provider === defaultValue?.provider,
                          saveLabel: t("chat.saveDefaultModel"),
                          defaultLabel: t("chat.defaultModel"),
                          onSave: () => saveDefault(option),
                        } : undefined}
                      >
                        <OptionLabel label={rowLabel(option)} identity={`${option.provider}/${option.modelId}`} />
                      </SelectorRow>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>,
          document.body,
        );
      })()}
    </div>
  );
}

function OptionLabel({ label, identity }: { label: string; identity?: string }) {
  return <span title={identity ? `${label} · ${identity}` : label} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>;
}
