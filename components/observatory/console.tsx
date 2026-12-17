"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity, ArrowDownToLine, ArrowRight, Check, ChevronDown,
  Clock3, ExternalLink, Image as ImageIcon, Info, Loader2,
  LockKeyhole, Maximize2, Orbit, Play, Radio, RefreshCw, Search,
  ShieldCheck, Sparkles, Square, Telescope, Users, WifiOff, X,
} from "lucide-react";
import type { ObservatoryState, Target } from "@/lib/observatory/types";
import PortalSharing from "@/components/observatory/portal-sharing";
import NightlySettings from "@/components/observatory/nightly-settings";
import { Sky } from "@/components/observatory/sky";
import { ObservatoryHeader, ObservatoryHeading } from "@/components/observatory/navigation";
import workspace from "@/components/observatory/workspace.module.css";
import { parseActionState, parseCatalogPage, parseObservatoryState, responseError, type CatalogPage } from "@/components/observatory/api-contract";
import { readSavedImageWithFallback } from "@/components/observatory/saved-image";
import { enhancedCaptureUrl } from "@/components/observatory/capture-display";
import { useLivePreview } from "@/components/observatory/use-live-preview";
import { previewRequestFor } from "@/components/observatory/live-preview";
import { connectionDisplay } from "@/components/observatory/connection-display";
import { targetAvailability } from "@/components/observatory/target-availability";
import ObservatoryChat from "@/components/observatory/chat";
import CaptureGallery from "@/components/observatory/capture-gallery";
import { roofDiagnostic, STARFRONT_ROOF_ANNOUNCEMENTS } from "@/lib/observatory/roof";

import dynamic from "next/dynamic";
import StackReplay from "./stack-replay";
const Explore=dynamic(()=>import("./explore"));

type Tab = "access" | "explore" | "observe" | "gallery" | "activity";
const activeStates = ["slewing", "focusing", "stacking", "observing", "unknown"];
const durationOptions = [5, 10, 15, 30];

function minutes(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
function time(value: string, seconds = false) {
  const d = new Date(value);
  return Number.isNaN(d.valueOf()) ? "—" : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}), timeZone: "America/Chicago" });
}
function date(value: string) {
  const d = new Date(value);
  return Number.isNaN(d.valueOf()) ? "—" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" });
}
function friendlyAction(action: string) {
  return action.replaceAll(/[_-]/g, " ").replace(/^./, (c) => c.toUpperCase());
}
function NameBadge({ name }: { name: string }) {
  return <span className="name-badge" aria-hidden="true">{name.split(/[ @]/).filter(Boolean).slice(0, 2).map(x => x[0]).join("").toUpperCase() || "S"}</span>;
}

export default function ObservatoryConsole({ initialTab = "observe" }: { initialTab?: Tab }) {
  const [editId, setEditId] = useState("");
  const [tab, setTab] = useState<Tab>(initialTab);
  const [state, setState] = useState<ObservatoryState | null>(null);
  const [targetId, setTargetId] = useState("");
  const [duration, setDuration] = useState(15);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [loading, setLoading] = useState(true);
  const [clock, setClock] = useState("");
  const [browserNow,setBrowserNow] = useState(() => Date.now());
  const [help, setHelp] = useState(false);
  const [updated, setUpdated] = useState("");
  const [stale, setStale] = useState(false);
  const [failedPreview, setFailedPreview] = useState("");
  const [loadedPreview, setLoadedPreview] = useState("");
  const [archiveEpoch, setArchiveEpoch] = useState(0);
  const [savedImage, setSavedImage] = useState({ url: "", src: "", status: "loading", enhanced: false });
  const [enhanceSaved, setEnhanceSaved] = useState(true);
  const [filter, setFilter] = useState("all");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [catalogVisibility, setCatalogVisibility] = useState("tonight");
  const [catalogPage, setCatalogPage] = useState(1);
  const [catalog, setCatalog] = useState<CatalogPage | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState("");
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [selectedCatalogTarget, setSelectedCatalogTarget] = useState<Target | null>(null);
  const selectedTargetId = useRef("");
  const viewport = useRef<HTMLDivElement>(null);
  const helpDialog = useRef<HTMLElement>(null);
  const pending = useRef(false);
  const refreshing = useRef(false);
  const refreshController = useRef<AbortController | null>(null);
  const requestSequence = useRef(0);
  const previewPhase = useRef("unknown");

  const adoptState = useCallback((next: ObservatoryState) => {
    const phase = next.mode === "live" ? next.run && activeStates.includes(next.run.state) ? "active" : "idle" : "simulator";
    // An archived JPEG can be large. Its URL changes once on entry to idle,
    // never on the ordinary four-second status poll.
    if (phase === "idle" && previewPhase.current !== "idle") setArchiveEpoch(epoch => epoch + 1);
    previewPhase.current = phase;
    setState(next);
  }, []);

  const refresh = useCallback(async (silent = true) => {
    if (pending.current || refreshing.current) return;
    refreshing.current = true;
    const controller = new AbortController();
    refreshController.current = controller;
    const seq = ++requestSequence.current;
    if (!silent) setLoading(true);
    try {
      const selectedQuery = selectedTargetId.current ? `?targetId=${encodeURIComponent(selectedTargetId.current)}` : "";
      const response = await fetch(`/api/observatory${selectedQuery}`, { cache: "no-store", credentials: "same-origin", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]) });
      if (response.status === 401) { window.location.assign("/login"); return; }
      const payload: unknown = await response.json();
      if (!response.ok) throw new Error(responseError(payload, "The observatory could not be reached."));
      const data = parseObservatoryState(payload);
      if (seq !== requestSequence.current || pending.current) return;
      adoptState(data);
      setTargetId(current => {
        const next = current || data.targets?.find((target: Target) => targetAvailability(target,Date.parse(data.serverTime)).selectable)?.id || "";
        selectedTargetId.current = next;
        return next;
      });
      setUpdated(data.serverTime || new Date().toISOString());
      setStale(false);
      setError("");
    } catch (e) {
      if (seq === requestSequence.current) {
        setStale(true);
        setError(e instanceof Error ? e.message : "The connection was interrupted. Try reconnecting.");
      }
    } finally { refreshing.current = false; if (refreshController.current === controller) refreshController.current = null; if (seq === requestSequence.current) setLoading(false); }
  }, [adoptState]);

  useEffect(() => {
    void refresh(false);
    const poll = setInterval(() => void refresh(), 4000);
    const tick = () => { const now=Date.now(); setBrowserNow(now); setClock(new Date(now).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "America/Chicago" })); };
    tick(); const clockInterval = setInterval(tick, 1000);
    return () => { clearInterval(poll); clearInterval(clockInterval); refreshController.current?.abort(); };
  }, [refresh]);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(""), 5000); return () => clearTimeout(timer); }, [toast]);
  const catalogMode = state?.mode;
  useEffect(() => {
    if (!catalogMode || tab !== "observe") return;
    const controller = new AbortController();
    setCatalogLoading(true); setCatalogError("");
    // Search is separate from the four-second status poll. Changing a query
    // aborts its old request, and its old reply cannot replace newer results.
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: catalogQuery.trim(), type: filter, visibility: catalogVisibility, page: String(catalogPage), pageSize: "24" });
      void (async () => {
        try {
          const response = await fetch(`/api/observatory/catalog?${params}`, { cache: "no-store", credentials: "same-origin", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) });
          if (response.status === 401) { window.location.assign("/login"); return; }
          const payload: unknown = await response.json();
          if (!response.ok) throw new Error(responseError(payload, "The sky catalog could not be loaded."));
          const result = parseCatalogPage(payload);
          if (controller.signal.aborted) return;
          setCatalog(result);
          if (result.page !== catalogPage) setCatalogPage(result.page);
          setSelectedCatalogTarget(previous => result.targets.find(target => target.id === previous?.id) || previous);
        } catch (error) {
          if (!controller.signal.aborted) setCatalogError(error instanceof Error ? error.message : "The sky catalog could not be loaded.");
        } finally { if (!controller.signal.aborted) setCatalogLoading(false); }
      })();
    }, catalogQuery.trim() ? 300 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [catalogMode, tab, catalogQuery, filter, catalogVisibility, catalogPage, catalogRefresh]);
  useEffect(() => {
    if (!catalogMode || tab !== "observe") return;
    const timer = setInterval(() => setCatalogRefresh(value => value + 1), 60000);
    return () => clearInterval(timer);
  }, [catalogMode, tab]);
  useEffect(() => {
    if (!help) return;
    const before = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    helpDialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setHelp(false); return; }
      if (event.key !== "Tab") return;
      const focusable = Array.from(helpDialog.current?.querySelectorAll<HTMLElement>('button, a[href], input, select, [tabindex="0"]') || []);
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => { document.body.style.overflow = previousOverflow; document.removeEventListener("keydown", onKeyDown); before?.focus(); };
  }, [help]);

  async function action(actionName: string, payload: Record<string, unknown> = {}) {
    if (pending.current) return;
    if (["stop","release","takeover","reconnect"].includes(actionName)) livePreview.pause();
    refreshController.current?.abort();
    pending.current = true; ++requestSequence.current;
    setBusy(actionName); setError("");
    try {
      const response = await fetch("/api/observatory/action", {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: actionName, idempotencyKey: crypto.randomUUID(), ...payload }), signal: AbortSignal.timeout(120000),
      });
      const result: unknown = await response.json();
      if (!response.ok) throw new Error(responseError(result, "The request could not be completed."));
      const nextState = parseActionState(result);
      adoptState(nextState); setUpdated(nextState.serverTime); setStale(false);
      if (actionName === "acquire" || actionName === "takeover") setToast("The controls are yours for this session.");
      if (actionName === "release") setToast(nextState.mode === "simulator" ? "Control released. Everyone can keep watching." : nextState.lease?.holderId === nextState.user.id ? "Releasing the telescope connection. Waiting for handback confirmation." : "Control released. The telescope connection has been closed.");
      if (actionName === "start") setToast("Observation accepted. Watch the session progress below.");
      if (actionName === "reconnect") setToast("Telescope connection requested. Waiting for confirmed device status.");
    } catch (e) {
      setStale(true);
      setError(e instanceof Error && e.name !== "TimeoutError" ? e.message : "The command result is unknown. Refreshing telescope state; the command will not be resent.");
    } finally { pending.current = false; setBusy(""); }
  }
  async function share() {
    try { await navigator.clipboard.writeText(window.location.origin); setToast("Link copied. The site’s access settings still apply."); }
    catch { setToast(`Share this address: ${window.location.origin}`); }
  }
  async function signOut() {
    if (busy) return; setBusy("logout");
    try {
      const response = await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
      if (!response.ok) throw new Error("Sign-out could not be completed.");
      window.location.assign("/login");
    } catch { setError("Sign-out could not be completed. Try again."); setBusy(""); }
  }
  async function fullscreen() {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await viewport.current?.requestFullscreen(); }
    catch { setToast("Fullscreen is unavailable in this browser view."); }
  }

  const planningNow=Date.parse(state?.serverTime || catalog?.serverTime || "") || browserNow;
  const selected = state?.targets.find(t => t.id === targetId) || catalog?.targets.find(t => t.id === targetId) || (selectedCatalogTarget?.id === targetId ? selectedCatalogTarget : undefined);
  const selectableTargets = [...new Map([...(selected ? [selected] : []), ...(state?.targets || []), ...(catalog?.targets || [])].map(target => [target.id, target])).values()];
  const selectTarget = (target: Target) => { if(!targetAvailability(target,planningNow).selectable)return; selectedTargetId.current = target.id; setTargetId(target.id); setSelectedCatalogTarget(target); };
  const selectedAvailability=selected?targetAvailability(selected,planningNow):null;
  const runningTarget = state?.targets.find(t => t.id === state.run?.targetId);
  const displayTarget = runningTarget || selected;
  const isOwner = state?.user.role === "owner";
  const canOperate = state?.user.role === "owner" || state?.user.role === "operator";
  const hasControl = Boolean(state?.lease && state.lease.holderId === state.user.id);
  const isQueued = Boolean(state?.queue.some(q => q.userId === state.user.id));
  const active = Boolean(state?.run && activeStates.includes(state.run.state));
  const ownerRecovery = Boolean(state?.mode === "live" && isOwner && active && !state.lease);
  const simulator = state?.mode === "simulator";
  const starfrontNetworkRequired = state?.mode === "live" && state.connection.reason === "starfront_network_required";
  const roofInfo=roofDiagnostic(state?.roof,browserNow,Boolean(simulator));
  const safe=roofInfo.safe;
  const liveReady = Boolean(state?.mode === "live" && state.liveControlEnabled && state.connection.status === "connected" && !stale && safe);
  const observingReady = Boolean(!stale && safe && (simulator || liveReady));
  const showingArchive = Boolean(state?.mode === "live" && !active);
  const savedCapture = state?.captures[0];
  const archiveIsPreview = savedCapture?.imageSource === "verified_preview";
  const previewPaused = ["stop","release","takeover","reconnect"].includes(busy);
  const livePreview = useLivePreview(state,stale,tab === "observe" && !previewPaused);
  const liveStack = livePreview.image;
  const currentPreviewRequest = previewPaused ? null : previewRequestFor(state,stale,browserNow);
  const liveViewUnavailable = !showingArchive && state?.run?.previewEnabled === false;
  const liveStackFresh = Boolean(liveStack && !livePreview.unavailable && currentPreviewRequest && currentPreviewRequest.revision === liveStack.revision && currentPreviewRequest.observedAt === liveStack.observedAt && currentPreviewRequest.frameStart === liveStack.frameStart && currentPreviewRequest.frameEnd === liveStack.frameEnd);
  const liveStackAge = liveStack ? Math.max(0,Math.floor((browserNow-Date.parse(liveStack.observedAt))/1000)) : 0;
  const liveStackFrames = liveStack ? liveStack.frameStart === liveStack.frameEnd ? `${liveStack.frameEnd} ${liveStack.frameEnd === 1 ? "frame" : "frames"}` : `${liveStack.frameStart}–${liveStack.frameEnd} frames` : "";
  const originalPreviewUrl = state?.mode === "live" ? showingArchive ? savedCapture?.previewUrl || `/api/observatory/latest-image?epoch=${archiveEpoch}` : state.run?.previewUrl || "" : "";
  const savedEnhancedUrl = showingArchive && savedCapture && enhanceSaved ? enhancedCaptureUrl(savedCapture) : "";
  const previewUrl = savedEnhancedUrl || originalPreviewUrl;
  const originalFallbackUrl = savedEnhancedUrl ? originalPreviewUrl : undefined;
  const archiveEnhanced = showingArchive && savedImage.url === previewUrl && savedImage.enhanced;
  const savedDownloadUrl = archiveEnhanced && savedCapture ? enhancedCaptureUrl(savedCapture, true) : savedCapture?.downloadUrl || originalPreviewUrl;
  const archiveStatus = savedImage.url === previewUrl ? savedImage.status : "loading";
  const archiveEmpty = showingArchive && archiveStatus === "empty";
  const imageSrc = showingArchive ? savedImage.url === previewUrl ? savedImage.src : "" : liveStack?.src || "";
  const previewFailed = showingArchive ? Boolean(previewUrl && (failedPreview === previewUrl || archiveStatus === "unavailable")) : !liveStack && livePreview.unavailable;
  const imageTarget = showingArchive ? state?.targets.find(target => target.id === savedCapture?.targetId) : runningTarget;
  const imageTargetName = simulator ? displayTarget?.name : showingArchive ? savedCapture?.targetName : state?.run?.targetName;
  const imageTitle = imageTarget?.catalog && imageTarget.catalog !== imageTargetName ? `${imageTarget.catalog} · ${imageTargetName}` : imageTargetName;
  const imageObservedAt = imageSrc && !previewFailed ? showingArchive ? savedCapture?.capturedAt : liveStack?.observedAt : undefined;
  const runLabel = state?.run ? state.run.state === "unknown" ? "Awaiting confirmation" : !simulator && state.run.state === "stacking" ? "Capturing" : friendlyAction(state.run.state) : !state ? "Connecting" : stale ? "Connection interrupted" : observingReady ? "Ready to observe" : "Observing paused";
  const commandDisabled = Boolean(busy || stale || !state);
  const connectionStarting = !stale && state?.connection.phase === "connecting";
  const connectionReleasing = !stale && state?.connection.phase === "releasing";
  const reconnectNeeded = !simulator && hasControl && !active && !starfrontNetworkRequired && state?.connection.status !== "connected" && !connectionStarting && !connectionReleasing;
  const connectionBanner = connectionDisplay(state,stale,liveReady);
  const canStart = hasControl && !active && safe && selectedAvailability?.selectable && selected?.captureSupported !== false && (simulator || selectedAvailability?.availableNow) && (simulator || state?.liveControlEnabled && state.connection.status === "connected");
  const leaseRemaining = state?.lease ? Math.max(0, Math.floor((Date.parse(state.lease.expiresAt) - Date.parse(state.serverTime)) / 1000)) : 0;
  const plannedSeconds = state?.run ? Math.max(1, (Date.parse(state.run.endsAt) - Date.parse(state.run.startedAt)) / 1000) : 0;
  const progress = state?.run ? Math.min(100, state.run.elapsedSeconds / plannedSeconds * 100) : 0;
  const catalogTargets = catalog?.targets || [];
  const catalogPages = catalog ? Math.max(1, Math.ceil(catalog.total / catalog.pageSize)) : 1;

  useEffect(() => {
    if (!showingArchive) return;
    const controller = new AbortController();
    let objectUrl = "";
    void readSavedImageWithFallback(previewUrl, originalFallbackUrl, AbortSignal.any([controller.signal, AbortSignal.timeout(65000)])).then(result => {
      if (controller.signal.aborted) return;
      if (result.status === "ready") objectUrl = URL.createObjectURL(result.blob);
      setSavedImage({ url: previewUrl, src: objectUrl, status: result.status, enhanced: result.enhanced });
    });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [showingArchive, previewUrl, originalFallbackUrl, archiveEpoch]);

  return <div className="observatory-app">
    <ObservatoryHeader isOwner={isOwner} tab={tab} onTabChange={next=>{setEditId("");setTab(next)}} name={state?.user.name} busy={Boolean(busy)} onShare={share} onHelp={() => setHelp(true)} onSignOut={signOut}/>

    <main className="main-content">
      <ObservatoryHeading tab={tab} clock={clock}/>

      <div className={`mode-banner ${connectionBanner.tone}`} role="status"><div className="mode-banner-icon">{simulator ? <Orbit size={18}/> : connectionStarting || connectionReleasing ? <Loader2 size={18} className="spinning"/> : connectionBanner.tone === "unavailable" ? <WifiOff size={18}/> : <Radio size={18}/>}</div><div><strong>{connectionBanner.title}</strong><span>{connectionBanner.detail}</span></div><span className="pill">{connectionBanner.pill}</span></div>
      {error && <div className="error-banner" role="alert"><WifiOff size={17}/><span>{error}</span><button onClick={() => void refresh(false)} disabled={Boolean(busy)}><RefreshCw size={14} className={loading ? "spinning" : ""}/> Refresh status</button></div>}

      <div className={workspace.observe} hidden={tab !== "observe"}>
        <div className={`observing-grid ${workspace.grid}`}>
          <div className={workspace.primary}>
          <section className="viewport-panel" aria-label="Telescope viewport">
            <div className={workspace.frame} ref={viewport}>
              <div className="viewport-top"><span className="viewport-label"><span className={`status-dot ${stale || !simulator && (!imageSrc || previewFailed || !showingArchive && !liveStackFresh) ? "amber" : ""}`}/>{!state ? "Telescope view" : simulator ? "Simulated preview" : showingArchive ? imageSrc && !previewFailed ? archiveIsPreview ? "Last verified stack" : "Latest capture" : "Shared captures" : liveStack ? liveStackFresh ? "Live stacked view" : "Last verified stack" : liveViewUnavailable ? "Live view unavailable" : previewFailed ? "Image unavailable" : "Waiting for stack"}</span><div className="viewport-buttons">{showingArchive && savedCapture && <button className="text-button" aria-label={enhanceSaved ? "Show original saved image" : "Show enhanced saved image"} aria-pressed={enhanceSaved} onClick={() => setEnhanceSaved(value => !value)}><Sparkles size={14}/>{enhanceSaved ? "Enhanced" : "Original"}</button>}{showingArchive && loadedPreview === previewUrl && !previewFailed && <a className="icon-button" href={savedDownloadUrl} download={archiveEnhanced ? "seestar-latest-enhanced.jpg" : "seestar-latest-saved.jpg"} aria-label={archiveEnhanced ? "Download enhanced shared capture" : "Download original shared capture"} title="Download image"><ArrowDownToLine size={16}/></a>}<button className="icon-button" onClick={fullscreen} aria-label="Toggle fullscreen preview" title="Fullscreen"><Maximize2 size={16}/></button></div></div>
              <div className="viewport">
              {simulator ? <Sky target={displayTarget?.catalog || "M31"}/> : imageSrc && !previewFailed ? <img className="live-preview" src={imageSrc} alt={showingArchive ? `${archiveEnhanced ? "Enhanced" : "Original"} saved telescope image of ${imageTitle || "a shared observation"}` : `Verified stacked telescope image of ${imageTitle || "this observation"}`} onLoad={() => { if (showingArchive) setLoadedPreview(previewUrl); }} onError={() => { if (showingArchive) setFailedPreview(previewUrl); }}/> : <div className="no-live-preview">{livePreview.loading && !showingArchive ? <Loader2 size={34} className="spinning"/> : <Telescope size={40} strokeWidth={1}/>}<h3>{!state ? "Connecting to the observatory" : archiveEmpty ? "No shared capture yet" : liveViewUnavailable ? "Live view unavailable" : previewFailed ? "Telescope image temporarily unavailable" : showingArchive ? "Loading shared capture" : "Waiting for the first verified stack"}</h3><p>{!state ? "The telescope connection is being checked." : archiveEmpty ? "Your first image will appear after an observation finishes." : showingArchive ? previewFailed ? "The saved image could not be retrieved. Try again." : "Checking the shared gallery." : liveViewUnavailable ? "Session status and frame progress still update. Saved images appear after confirmed completion when available." : state.run ? "A stacked image appears when the telescope supplies a verified JPEG for this observation. Status and frame progress update separately." : "The telescope has not supplied an image. Connection and safety status appear above."}</p>{showingArchive && previewFailed && <button className="text-button" onClick={() => { setFailedPreview(""); setArchiveEpoch(epoch => epoch + 1); }}><RefreshCw size={13}/>Retry image</button>}</div>}
              </div>
              {((!showingArchive && (simulator || state?.run)) || (showingArchive && imageSrc && !previewFailed && savedCapture)) && <div className={workspace.caption}>
                <h2>{imageTitle || "Telescope view"}</h2>
                {imageObservedAt && <p>Last image · <time dateTime={imageObservedAt}>{date(imageObservedAt)} at {time(imageObservedAt,true)} CT</time></p>}
                {showingArchive && savedCapture && <p>{archiveEnhanced ? "Auto enhanced · noise reduced" : enhanceSaved ? "Enhancement unavailable · showing original" : "Original telescope image"}</p>}
                {(simulator || !showingArchive || archiveIsPreview) && <p>{simulator ? "Illustrative sky · not telescope output" : showingArchive ? "Saved during the observation" : liveStack ? `${liveStackFrames} · image ${liveStackAge}s old` : "Waiting for verified telescope imagery"}</p>}
                {!showingArchive && liveStack && (liveViewUnavailable || previewPaused || livePreview.unavailable || !liveStackFresh) && <p role="status">{liveViewUnavailable ? "Live view is unavailable; keeping the last verified stack." : previewPaused ? "Observation controls are updating; showing the last verified stack." : livePreview.unavailable ? "Latest image update unavailable; keeping the last verified stack." : "Showing the last verified image while awaiting a fresh stack."}</p>}
              </div>}
              {state?.run && !showingArchive && <div className="preview-metrics"><div><span className="metric-label">Status</span><strong className={active ? "text-mint" : ""}>{runLabel}</strong></div><div><span className="metric-label">{simulator ? "Simulated integration" : "Integration"}</span><strong>{state?.run && state.run.frames > 0 && state.run.exposureSeconds > 0 ? minutes(state.run.frames * state.run.exposureSeconds) : simulator ? "00:00" : "—"}<small>{state?.run && state.run.frames > 0 ? " min" : ""}</small></strong></div><div><span className="metric-label">Frames</span><strong>{state?.run?.frames ?? "—"}<small>{state?.run?.frames ? simulator ? " simulated" : " recorded" : ""}</small></strong></div><div className="preview-updated"><span className="metric-label">Status updated</span><strong>{updated ? time(updated, true) : "—"}<span className={`sync-dot ${stale ? "amber" : ""}`}/></strong></div></div>}
            </div>
          </section>
        <StackReplay key={state?.user.id} image={liveStack} run={state?.run}/>
        {state?.run && <section className="run-progress panel" aria-label="Observation progress"><div className="run-title"><span className={`status-dot ${state.run.state === "unknown" ? "amber" : ""}`}/><strong>{state.run.targetName}</strong><span>{runLabel}</span></div><div className="progress-track" role="progressbar" aria-label={simulator ? "Simulated capture progress" : "Session time elapsed"} aria-valuenow={Math.round(progress)} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${progress}%` }}/></div><div className="run-time"><strong>{minutes(state.run.elapsedSeconds)}</strong><span>/ {minutes(plannedSeconds)}</span></div></section>}

          <section id="sky-catalog" className="target-section" aria-label="Sky catalog">
          <div className="section-heading"><div><p className="eyebrow">THE SKY FROM STARFRONT</p><h2>Choose your next discovery.</h2></div></div>
          <p className="catalog-intro">Choose an object visible tonight, or browse the full catalog. Observing windows are shown in Starfront local time (CT).</p>
          <div className="catalog-toolbar">
            <label className="catalog-search"><Search size={14}/><span className="sr-only">Search sky catalog</span><input type="search" value={catalogQuery} maxLength={120} placeholder="Name, Messier, NGC or IC number" onChange={event => { setCatalogQuery(event.target.value); setCatalogPage(1); }}/></label>
            <div className="catalog-filter"><select aria-label="Filter celestial targets" value={filter} onChange={event => { setFilter(event.target.value); setCatalogPage(1); }}><option value="all">All objects</option><option value="galaxy">Galaxies</option><option value="nebula">Nebulae</option><option value="planet">Planets</option><option value="cluster">Clusters</option></select><ChevronDown size={13}/></div>
            <div className="catalog-filter"><select aria-label="Filter target visibility" value={catalogVisibility} onChange={event => { setCatalogVisibility(event.target.value); setCatalogPage(1); }}><option value="tonight">Visible tonight</option><option value="all">Full catalog</option></select><ChevronDown size={13}/></div>
          </div>
          <div className="catalog-results-summary" role="status" aria-live="polite"><span>{catalogLoading ? "Updating sky catalog…" : catalog ? `${catalog.total.toLocaleString()} ${catalog.total === 1 ? "object" : "objects"} found` : "Sky catalog"}</span>{catalog && <span>Positions checked {time(catalog.serverTime)} CT</span>}</div>
          {catalogError ? <div className="catalog-error" role="alert"><p>{catalogError}</p><button className="text-button" onClick={() => setCatalogRefresh(value => value + 1)}><RefreshCw size={13}/>Retry catalog</button></div> : <div className="target-grid" aria-busy={catalogLoading}>
            {catalogTargets.map((target, index) => <TargetCard key={target.id} target={target} selected={target.id === selected?.id} index={index} onSelect={() => selectTarget(target)} disabled={active || Boolean(busy) || catalogLoading} now={planningNow}/>)}
            {!catalog && catalogLoading && <div className="catalog-loading"><Loader2 size={20} className="spinning"/><span>Loading your sky catalog…</span></div>}
            {!catalogLoading && catalog && !catalogTargets.length && <p className="catalog-empty">No matching objects. Try another name, category or visibility filter.</p>}
          </div>}
          {catalog && !catalogError && <nav className="catalog-pagination" aria-label="Sky catalog pages"><button className="text-button" disabled={catalogLoading || catalogPage <= 1} onClick={() => setCatalogPage(page => Math.max(1, page - 1))}>Previous</button><span>Page {catalog.page.toLocaleString()} of {catalogPages.toLocaleString()}</span><button className="text-button" disabled={catalogLoading || catalogPage >= catalogPages} onClick={() => setCatalogPage(page => page + 1)}>Next</button></nav>}
        </section>
          </div>
          <div className={workspace.sidebar}>
          <aside className="session-panel panel">
            <div className="panel-heading"><h2>Observation</h2><span className={`pill small ${hasControl && !stale ? "green" : ""}`}>{!state ? "Checking" : stale ? "Status unavailable" : hasControl ? "Your turn" : active && !state.lease ? "Needs attention" : state.lease ? "Watching" : "Available"}</span></div>
            {state?.lease && <div className="pilot-card"><NameBadge name={state.lease.holderName}/><div><strong>{hasControl ? "Your session" : state.lease.holderName}</strong><span>{hasControl ? `${minutes(leaseRemaining)} remaining` : "Currently at the controls"}</span></div><span className="status-dot"/></div>}
            <div className={workspace.fieldHeading}><label className="field-label" htmlFor="target">Target</label><a className={workspace.browse} href="#sky-catalog">Browse catalog</a></div><div className="select-wrap"><select id="target" value={selected?.id || ""} onChange={event => { const target = selectableTargets.find(item => item.id === event.target.value); if (target) selectTarget(target); }} disabled={active || Boolean(busy) || !state}><option value="" disabled>Select a target</option>{selectableTargets.map(target => { const availability=targetAvailability(target,planningNow); return <option key={target.id} value={target.id} disabled={!availability.selectable}>{target.catalog === target.name ? target.catalog : `${target.catalog} · ${target.name}`}{!availability.selectable ? ` · ${availability.label.toLowerCase()}` : ""}{target.captureSupported === false ? " · view only" : ""}</option>; })}</select><ChevronDown size={15}/></div>
            {selectedAvailability && <p className={`selected-target-note ${selectedAvailability.availableNow ? "available-now" : ""}`}><Clock3 size={13}/><span><strong>{selectedAvailability.label}</strong><span className={workspace.windowTime}>{selectedAvailability.times}</span></span></p>}
            {selected?.captureSupported === false && <p className="selected-target-note"><Info size={13}/>{selected.captureReason || "This target is available to browse; capture is not supported yet."}</p>}
            <div className="duration-heading"><label className="field-label">Duration</label></div><div className="duration-options" role="group" aria-label="Capture duration in minutes">{durationOptions.map(value => <button key={value} aria-pressed={duration === value} className={duration === value ? "selected" : ""} onClick={() => setDuration(value)} title={value === 30 ? "Rest of session, up to 30 minutes" : `${value} minutes`} disabled={active || Boolean(busy) || (hasControl && value !== 30 && value * 60 > leaseRemaining)}>{value === 30 ? "Rest" : `${value} min`}</button>)}</div>
            <div className={workspace.actions}>
            {ownerRecovery ? <><p className="safety-message"><LockKeyhole size={13}/>The control session expired while the telescope still needs confirmation.</p><button className="button button-stop full" disabled={commandDisabled} onClick={() => action("stop", { generation: state?.leaseGeneration })}>{busy === "stop" ? <Loader2 size={15} className="spinning"/> : <Square size={13}/>}Stop telescope observation</button><button className="text-button release-button" disabled={commandDisabled} onClick={() => action("release", { generation: state?.leaseGeneration })}>Release telescope connection</button></> : hasControl ? <>
              {active ? <button className="button button-stop full" disabled={commandDisabled} onClick={() => action("stop", { generation: state?.lease?.generation })}>{busy === "stop" ? <Loader2 size={15} className="spinning"/> : <Square size={13}/>}Stop observation</button> : reconnectNeeded ? <button className="button button-primary full" disabled={commandDisabled || !canOperate} onClick={() => action("reconnect", { generation: state?.lease?.generation })}>{busy === "reconnect" ? <Loader2 size={15} className="spinning"/> : <RefreshCw size={15}/>}Reconnect telescope</button> : connectionStarting || connectionReleasing ? <button className="button button-primary full" disabled><Loader2 size={15} className="spinning"/>{connectionStarting ? "Connecting telescope…" : "Releasing connection…"}</button> : <button className="button button-primary full" disabled={commandDisabled || !canStart || !selected} onClick={() => action("start", { targetId: selected?.id, durationMinutes: duration, generation: state?.lease?.generation })}>{busy === "start" ? <Loader2 size={15} className="spinning"/> : <Play size={14} fill="currentColor"/>}Start observation<ArrowRight size={15}/></button>}
              <button className="text-button release-button" disabled={commandDisabled} onClick={() => action("release", { generation: state?.lease?.generation })}>Release control</button>
            </> : !state?.lease ? <button className="button button-primary full" disabled={commandDisabled || !canOperate || starfrontNetworkRequired} onClick={() => action("acquire")}>{busy === "acquire" ? <Loader2 size={15} className="spinning"/> : <Telescope size={16}/>}Take control<ArrowRight size={15}/></button> : <button className="button button-primary full" disabled={commandDisabled || !canOperate} onClick={() => action(isQueued ? "leave-queue" : "join-queue")}>{busy.includes("queue") ? <Loader2 size={15} className="spinning"/> : <Users size={16}/>} {isQueued ? "Leave queue" : "Join queue"}</button>}
            </div>
            {!hasControl && canOperate && !state?.lease && !active && <p className={workspace.sessionTerm}>30-minute session</p>}
            {!safe && state && <p className="safety-message"><LockKeyhole size={13}/>{roofInfo.message}</p>}
            <div className="queue-section"><div><span className="field-label">Queue</span><span className="queue-count">{!state ? "Checking…" : state.queue.length ? `${state.queue.length} waiting` : "No one waiting"}</span></div>{state?.queue.length ? <ol className="queue-list">{state.queue.map((q, i) => <li key={q.userId}><span>{String(i + 1).padStart(2, "0")}</span><strong>{q.userId === state.user.id ? "You" : q.name}</strong><Clock3 size={12}/></li>)}</ol> : null}</div>
            {isOwner && state?.lease && !hasControl && <button className="text-button takeover-button" disabled={commandDisabled} onClick={() => action("takeover")}><ShieldCheck size={13}/> Take over as owner</button>}
          </aside>
          {state?.user && <ObservatoryChat key={state.user.id} visible={tab === "observe"}/>}
          <aside className="conditions-panel panel">
            <div className="panel-heading"><h2>Starfront roofs</h2></div>
            <div className="roof-display"><span className={`roof-icon ${safe ? "open" : ""}`}><svg viewBox="0 0 40 40" aria-hidden="true"><path d="M6 21 20 9l14 12M11 19v14h18V19M16 33V23h8v10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg></span><div><strong>{state ? roofInfo.title : "Checking roof status"}</strong><span>{simulator ? "Simulated conditions" : "Observatory-wide status"}</span></div><span className={`status-dot ${safe ? "" : "amber"}`}/></div>
            <dl className="condition-list"><div><dt>{simulator ? "Simulation refreshed" : "Last checked"}</dt><dd>{simulator ? state?.roof.updatedAt ? `${time(state.roof.updatedAt,true)} CT` : "—" : state?.roof.checkedAt ? `${time(state.roof.checkedAt,true)} CT` : "Not available"}</dd></div></dl>
            <RoofAnnouncements/>
          </aside>
          </div>
        </div>
      </div>

      {tab === "access" && isOwner && <div className="settings-grid"><PortalSharing onNotice={setToast}/><NightlySettings/><section className="panel system-panel"><div className="panel-heading"><div><p className="eyebrow">THE CONNECTION</p><h2>Telescope & safety</h2></div><ShieldCheck size={19}/></div><div className="system-status"><span className="system-orbit"><Orbit size={30} strokeWidth={1}/></span><h3>{simulator ? "Ready for a practice run." : connectionBanner.title}</h3><p>{simulator ? "Sessions, sharing, and the observing log are real. Telescope movement and imagery are simulated." : connectionBanner.detail}</p></div><dl className="condition-list"><div><dt>Operating mode</dt><dd>{simulator ? "Simulator" : "Live"}</dd></div><div><dt>Your role</dt><dd className="capitalize">{state?.user.role || "—"}</dd></div><div><dt>Hardware commands</dt><dd>{liveReady ? "Enabled" : "Paused"}</dd></div><div><dt>Connection checked</dt><dd>{state?.connection.checkedAt && Date.parse(state.connection.checkedAt) > 0 ? time(state.connection.checkedAt) : "—"}</dd></div></dl>{simulator && isOwner && <div className="simulation-tools"><span className="field-label">SIMULATE ROOF CONDITIONS</span><div className="roof-toggle"><button disabled={commandDisabled} className={state?.roof.status === "open" ? "selected" : ""} onClick={() => action("roof", { status: "open" })}><Check size={14}/>Roof open</button><button disabled={commandDisabled} className={state?.roof.status === "closed" ? "selected" : ""} onClick={() => action("roof", { status: "closed" })}><LockKeyhole size={13}/>Roof closed</button></div><p>Close the simulated roof to verify that observing controls pause.</p></div>}<a className="system-doc-link" href="https://status.starfront.space" target="_blank" rel="noopener noreferrer">Starfront observatory status<ExternalLink size={14}/></a><RoofAnnouncements/></section></div>}
      {tab === "explore" && state && <Explore key={state.user.id} state={state} stale={stale} initial={editId} select={target=>{selectTarget(target);setTab("observe")}}/>}
      {tab === "gallery" && <section className="gallery-section"><div className="section-heading"><div><p className="eyebrow">THE SHARED COLLECTION</p><h2>{state?.captures.length || 0} captures. One shared sky.</h2></div><span className="gallery-stat">{state?.stats.integrationMinutes || 0} minutes of {simulator ? "simulated integration" : "recorded exposure"}</span></div>{state?.captures.length ? <CaptureGallery captures={state.captures} edit={id=>{setEditId(id);setTab("explore");window.scrollTo(0,0)}}/> : <EmptyState icon={<ImageIcon size={32} strokeWidth={1}/>} title="Your first capture starts here." description="Choose an object, collect a little light, and save your observation. Everyone’s discoveries will live together here." action={<button className="button button-primary" onClick={() => setTab("observe")}>Explore the sky<ArrowRight size={15}/></button>}/>}</section>}

      {tab === "activity" && <section className="activity-section panel"><div className="panel-heading"><div><p className="eyebrow">EVERY TURN AT THE TELESCOPE</p><h2>Observatory activity</h2></div><span className="pill small">{state?.audit.length || 0} RECENT EVENTS</span></div>{state?.audit.length ? <ol className="activity-list">{state.audit.map(entry => <li key={entry.id}><span className="activity-event-icon">{entry.action.includes("start") ? <Play size={14}/> : entry.action.includes("invite") ? <Users size={14}/> : <Activity size={14}/>}</span><div><h3>{friendlyAction(entry.action)}</h3><p>{entry.detail}</p><span>{entry.actor}</span></div><time dateTime={entry.createdAt}>{date(entry.createdAt)}<span>{time(entry.createdAt)}</span></time></li>)}</ol> : <EmptyState icon={<Activity size={30} strokeWidth={1}/>} title="A fresh observing log." description="Sessions, commands, and access changes appear here, with the person who made them."/>}</section>}


      <footer className="site-footer"><div className="footer-brand"><Sparkles size={14}/><span>A shared sky is a bigger sky.</span></div><div><span className={`status-dot ${stale ? "amber" : ""}`}/>{stale ? "Reconnecting" : loading ? "Connecting" : "Synced"}<span className="footer-divider">/</span>{!state ? "Checking mode" : simulator ? "Simulator" : "Live"}<span className="footer-divider">/</span><span>Seestar Share</span></div></footer>
    </main>
    {toast && <div className="toast" role="status"><Check size={16}/><span>{toast}</span><button className="icon-button" aria-label="Dismiss notification" onClick={() => setToast("")}><X size={14}/></button></div>}
    {help && <div className="modal-backdrop" onClick={() => setHelp(false)}><section ref={helpDialog} className="help-dialog panel" role="dialog" aria-modal="true" aria-labelledby="help-title" onClick={e => e.stopPropagation()}><button className="icon-button modal-close" onClick={() => setHelp(false)} aria-label="Close help"><X size={18}/></button><span className="help-star"><Sparkles size={28} strokeWidth={1}/></span><p className="eyebrow">ONE TELESCOPE. A SHARED EXPERIENCE.</p><h2 id="help-title">Everyone gets a window.</h2><p>Everyone with the shared password can watch. One person at a time reserves the controls, chooses an object, and starts a timed observation.</p><ol><li><strong>Take a turn.</strong> Reserve a 30-minute control session.</li><li><strong>Pick something wonderful.</strong> Select a target and capture duration.</li><li><strong>Follow the observation.</strong> Follow its status, then view and download confirmed telescope images in the gallery.</li></ol><div className="private-notice"><Info size={16}/><p>{simulator ? "Simulator mode never moves a physical telescope. Its imagery is illustrative." : "Telescope status updates during the session. Confirmed saved images appear in the gallery after observing finishes."}</p></div><a className="credits-back" href="/credits">Image sources and licenses</a><button className="button button-primary full" onClick={() => setHelp(false)}>Back to the sky<ArrowRight size={15}/></button></section></div>}
  </div>;
}

function TargetCard({ target, selected, onSelect, disabled, index, now }: { target: Target; selected: boolean; onSelect: () => void; disabled: boolean; index: number; now: number }) {
  const reference=target.referenceImage;
  const [failedPhoto,setFailedPhoto]=useState("");
  const availability=targetAvailability(target,now);
  const selectionDisabled=disabled||!availability.selectable;
  const captureLabel = target.captureSupported === false ? "View only · capture unavailable" : `${target.minimumMinutes}+ min suggested exposure`;
  return <article className={`target-card ${selected ? "selected" : ""} ${selectionDisabled ? "unavailable" : ""} ${!availability.selectable ? "not-available-now" : ""}`}>
    <button className="target-select" onClick={onSelect} disabled={selectionDisabled} aria-pressed={selected}>
      <div className={`target-thumbnail target-tone-${index % 4}`}>
        {reference ? failedPhoto !== reference.url ? <img className={`target-reference-photo${reference.fieldDescription ? " wide-field" : ""}`} src={reference.url} alt={`${target.catalog} captured with ${reference.telescope} by ${reference.author}. ${reference.fieldDescription ? `${reference.fieldDescription} ` : ""}Photo from another observer.`} title={`${reference.telescope} · ${reference.author} · ${reference.license}${reference.fieldDescription ? ` · ${reference.fieldDescription}` : ""}`} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={()=>setFailedPhoto(reference.url)}/> : <div className="reference-photo-placeholder" role="img" aria-label={`${target.catalog} Seestar photo unavailable`}><ImageIcon size={23} strokeWidth={1}/><span>Seestar photo unavailable</span></div> : <div className="catalog-symbol" role="img" aria-label={`${target.type} catalog symbol; Seestar photo not yet available`}>{target.type === "Planet" ? <Orbit size={30} strokeWidth={1}/> : <Telescope size={27} strokeWidth={1}/>}<span>{target.catalog}</span></div>}
        <span className="catalog-illustration-label">{reference ? failedPhoto !== reference.url ? "Taken by Seestar" : "Photo unavailable" : "Catalog symbol"}</span>
        {selected && <span className="target-check"><Check size={12}/></span>}
      </div>
      <div className="target-card-content"><span className="target-catalog">{target.catalog}<span>{target.type}</span></span><strong>{target.name}</strong><span className="target-description">{target.description}</span>{(typeof target.magnitude === "number" || typeof target.majorAxisArcminutes === "number") && <span className="target-properties">{[typeof target.magnitude === "number" ? `Magnitude ${target.magnitude.toFixed(1)}${target.magnitudeBand ? ` (${target.magnitudeBand})` : ""}` : "", typeof target.majorAxisArcminutes === "number" ? `${target.majorAxisArcminutes.toFixed(1)}′ across` : ""].filter(Boolean).join(" · ")}</span>}<span className={`target-availability ${availability.availableNow ? "available-now" : ""}`}>{availability.label}</span><span className="target-observing-times">{availability.times}</span><span className="target-duration"><Clock3 size={11}/>{captureLabel}{availability.selectable && <ArrowRight size={13}/>}</span></div>
    </button>
  </article>;
}
function EmptyState({ icon, title, description, action }: { icon: React.ReactNode; title: string; description: string; action?: React.ReactNode }) {
  return <div className="empty-state"><span className="empty-icon">{icon}</span><h3>{title}</h3><p>{description}</p>{action}</div>;
}

function RoofAnnouncements() {
  return <div className="roof-announcements"><a href={STARFRONT_ROOF_ANNOUNCEMENTS} target="_blank" rel="noopener noreferrer">Roof announcements (Discord)<ExternalLink size={12}/></a></div>;
}
