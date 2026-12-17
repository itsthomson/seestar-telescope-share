"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, ExternalLink, Maximize2, Sparkles, Telescope, X, ZoomIn, ZoomOut } from "lucide-react";
import type { Capture } from "@/lib/observatory/types";
import { Sky } from "@/components/observatory/sky";
import { captureFrameDescription, captureImageVersion, enhancedCaptureUrl } from "@/components/observatory/capture-display";
import styles from "@/components/observatory/capture-gallery.module.css";

function captureDate(value: string) {
  return new Date(value).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago", timeZoneName: "short" });
}

function sessionDuration(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(whole / 60)).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`;
}

/** Enhancement failure always falls back to the exact original capture. */
function useCapturePhoto(capture: Capture, enhance = true) {
  const [failed, setFailed] = useState<string[]>([]);
  const [loaded, setLoaded] = useState("");
  const requested = enhance && capture.mode === "live" ? enhancedCaptureUrl(capture) : capture.previewUrl;
  const source = failed.includes(requested) ? capture.previewUrl : requested;
  const available = Boolean(source && !failed.includes(source));
  const enhanced = source === enhancedCaptureUrl(capture);
  return {
    source, available, enhanced, ready: available && loaded === source,
    enhancementFailed: enhance && failed.includes(enhancedCaptureUrl(capture)),
    onLoad: () => setLoaded(source),
    onError: () => setFailed(previous => previous.includes(source) ? previous : [...previous, source]),
    downloadUrl: enhanced ? enhancedCaptureUrl(capture, true) : capture.downloadUrl,
  };
}

function Photo({ capture, photo, lazy = false }: { capture: Capture; photo: ReturnType<typeof useCapturePhoto>; lazy?: boolean }) {
  if (capture.mode === "simulator") return <Sky target={capture.targetId} compact/>;
  return photo.available ? <img key={photo.source} src={photo.source} alt={`${photo.enhanced ? "Enhanced" : "Original"} telescope image of ${capture.targetName}`} loading={lazy ? "lazy" : "eager"} decoding="async" onLoad={photo.onLoad} onError={photo.onError}/> : <div className="capture-image-placeholder" role="img" aria-label={`Photo unavailable for ${capture.targetName}`}><Telescope size={30} strokeWidth={1}/><span>Photo unavailable</span></div>;
}

function CaptureCard({ capture, onOpen, edit }: { edit:(id:string)=>void; capture: Capture; onOpen: () => void }) {
  const photo = useCapturePhoto(capture);
  const frames = captureFrameDescription(capture);
  return <article className="capture-card panel">
    <div className="capture-image">
      <button className={styles.openPhoto} onClick={onOpen} aria-label={`View larger photo of ${capture.targetName}`}>
        <Photo capture={capture} photo={photo} lazy/>
        <span className={styles.openHint}><Maximize2 size={13}/>View photo</span>
      </button>
      <span className={`pill small ${styles.provenance}`}>{capture.mode === "simulator" ? "SIMULATED CAPTURE" : capture.imageSource === "verified_preview" ? "LAST VERIFIED STACK" : "TELESCOPE CAPTURE"}</span>
      {capture.mode === "live" && photo.ready && photo.enhanced && <span className={styles.enhancedBadge}><Sparkles size={11}/>Auto enhanced</span>}
    </div>
    <div className="capture-info"><div><h3><button className={styles.titleButton} onClick={onOpen}>{capture.targetName}</button></h3><p>{captureDate(capture.capturedAt)}{capture.imageSource !== "verified_preview" && <> · {sessionDuration(capture.durationSeconds)} session</>} · <span title={frames.detail}>{frames.label}</span></p></div><a className="icon-button download-button" href={photo.downloadUrl} aria-label={`Download ${photo.enhanced ? "enhanced " : ""}${capture.targetName}`} download><ArrowDownToLine size={17}/></a></div>
    <p className="capture-by">Captured by {capture.requestedBy} · <button className="text-button" onClick={()=>edit(capture.id)}>Open darkroom</button>{capture.mode === "live" && photo.enhancementFailed && <span className={styles.originalNote}> · Original image</span>}</p>
  </article>;
}

function CaptureViewer({ capture, onClose, edit }: { edit:(id:string)=>void; capture: Capture; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [enhance, setEnhance] = useState(true);
  const [zoom, setZoom] = useState(false);
  const photo = useCapturePhoto(capture, enhance);
  const frames = captureFrameDescription(capture);
  useEffect(() => {
    const node = dialog.current;
    const focused = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    node?.showModal();
    document.body.style.overflow = "hidden";
    return () => { node?.close(); document.body.style.overflow = overflow; focused?.focus(); };
  }, []);
  return <dialog ref={dialog} className={styles.viewer} aria-labelledby="capture-viewer-title" onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className={styles.viewerContent}>
      <header className={styles.viewerHeader}><div><h2 id="capture-viewer-title">{capture.targetName}</h2><p>{captureDate(capture.capturedAt)} · <span title={frames.detail}>{frames.label}</span></p></div><button className="icon-button" aria-label="Close photo" autoFocus onClick={onClose}><X size={20}/></button></header>
      <div className={styles.toolbar}>
        {capture.mode === "live" && <div className={styles.versions} role="group" aria-label="Photo processing"><button aria-pressed={enhance} onClick={() => setEnhance(true)}><Sparkles size={14}/>Enhanced</button><button aria-pressed={!enhance} onClick={() => setEnhance(false)}>Original</button></div>}
        <div className={styles.viewerActions}>
          {capture.mode === "live" && <button className="text-button" onClick={() => setZoom(value => !value)} aria-pressed={zoom}>{zoom ? <ZoomOut size={15}/> : <ZoomIn size={15}/>}{zoom ? "Fit to screen" : "100%"}</button>}
          {capture.mode === "live" && photo.available && <a className="icon-button" href={photo.source} target="_blank" rel="noopener noreferrer" aria-label="Open full resolution image in a new tab" title="Open full resolution"><ExternalLink size={16}/></a>}
          <a className="icon-button" href={photo.downloadUrl} download aria-label={`Download ${photo.enhanced ? "enhanced" : "original"} photo`} title="Download photo"><ArrowDownToLine size={17}/></a>
        </div>
      </div>
      <div className={`${styles.viewerPhoto} ${zoom ? styles.zoomed : ""}`}><Photo capture={capture} photo={photo}/></div>
      <footer className={styles.viewerFooter}><span>{capture.mode === "simulator" ? "Simulated capture · illustrative imagery" : !photo.available ? "Photo unavailable" : photo.enhancementFailed ? "Enhancement unavailable · showing original" : photo.enhanced ? photo.ready ? "Auto enhanced · noise reduced, color and contrast adjusted" : "Preparing enhanced image…" : "Original telescope image"}</span><span>Captured by {capture.requestedBy} · <button className="text-button" onClick={()=>edit(capture.id)}>Open darkroom</button></span></footer>
    </div>
  </dialog>;
}

export default function CaptureGallery({ captures, edit }: { captures: Capture[]; edit:(id:string)=>void }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = captures.find(capture => capture.id === selectedId);
  return <><div className="gallery-grid">{captures.map(capture => <CaptureCard edit={edit} key={`${capture.id}:${captureImageVersion(capture)}`} capture={capture} onOpen={() => setSelectedId(capture.id)}/>)}</div>{selected && <CaptureViewer edit={edit} key={`${selected.id}:${captureImageVersion(selected)}`} capture={selected} onClose={() => setSelectedId(null)}/>}</>;
}
