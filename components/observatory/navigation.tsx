"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, CircleHelp, Clock3, Copy, LogOut, Settings2, Sparkles } from "lucide-react";
import styles from "./navigation.module.css";

type ObservatoryTab = "observe" | "explore" | "gallery" | "activity" | "access";
const primaryTabs = [{ id: "observe", label: "Observe" }, { id: "explore", label: "Explore" }, { id: "gallery", label: "Gallery" }, { id: "activity", label: "Activity" }] as const;
type HeaderProps = {
  tab: ObservatoryTab; onTabChange: (tab: ObservatoryTab) => void;
  name?: string; isOwner: boolean; busy: boolean;
  onShare: () => void | Promise<void>; onHelp: () => void; onSignOut: () => void | Promise<void>;
};

export function ObservatoryHeader({ tab, onTabChange, name, isOwner, busy, onShare, onHelp, onSignOut }: HeaderProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const initials = name?.split(/[ @]/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase();

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setOpen(false); trigger.current?.focus(); }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || []);
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
      items[next]?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", keyboard);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", keyboard);
    };
  }, [open]);

  function choose(action: () => void | Promise<void>) {
    setOpen(false);
    trigger.current?.focus();
    void action();
  }

  return <header className={styles.header}>
    <div className={styles.inner}>
      <a className={styles.brand} href="/" aria-label="Seestar Share home"><Sparkles size={23} strokeWidth={1.4}/><span>seestar</span></a>
      <nav className={styles.nav} aria-label="Main navigation">{primaryTabs.map(({ id, label }) => <button type="button" key={id} className={`${styles.navItem}${tab === id ? ` ${styles.active}` : ""}`} onClick={() => { setOpen(false); onTabChange(id); }} aria-current={tab === id ? "page" : undefined}>{label}</button>)}</nav>
      <div className={styles.actions}>
        <button type="button" className={styles.share} onClick={() => void onShare()} aria-label="Share observatory"><Copy size={14}/><span>Share</span></button>
        <div className={styles.account} ref={root}>
          <button type="button" ref={trigger} className={styles.accountTrigger} aria-label="Account menu" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen(value => !value)} onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); } }}><span className={styles.avatar} aria-hidden="true">{initials || "·"}</span><ChevronDown size={12} aria-hidden="true"/></button>
          {open && <div ref={menu} id={menuId} className={styles.menu} role="menu" aria-label="Account options">
            <div className={styles.menuIdentity}>{name || "Connecting…"}</div>
            {isOwner && <button type="button" role="menuitem" onClick={() => choose(() => onTabChange("access"))} aria-current={tab === "access" ? "page" : undefined}><Settings2 size={15}/>Settings</button>}
            <button type="button" role="menuitem" onClick={() => choose(onHelp)}><CircleHelp size={15}/>Help</button>
            <div className={styles.menuDivider} role="separator"/>
            <button type="button" role="menuitem" onClick={() => choose(onSignOut)} disabled={busy}><LogOut size={15}/>Sign out</button>
          </div>}
        </div>
      </div>
    </div>
  </header>;
}

export function ObservatoryHeading({ tab, clock }: { tab: ObservatoryTab; clock: string }) {
  const title = tab === "observe" ? "Observatory" : tab === "explore" ? "Explore" : tab === "gallery" ? "Gallery" : tab === "activity" ? "Activity" : "Settings";
  return <div className={styles.heading}>
    <div><h1>{title}</h1><p>Starfront <span>·</span> Rockwood, Texas</p></div>
    <div className={styles.time} title="Observatory time · America/Chicago"><Clock3 size={14} aria-hidden="true"/><time dateTime={clock || undefined} aria-label={`Observatory time: ${clock ? clock.slice(0, 5) : "checking"} Central Time`}>{clock ? clock.slice(0, 5) : "--:--"}<span> CT</span></time></div>
  </div>;
}
