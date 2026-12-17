"use client";
import { useEffect, useRef, useState } from "react";
import type { ObservatoryState } from "../../lib/observatory/types.ts";
import { LivePreviewStream, previewRequestFor, type PreviewState } from "./live-preview.ts";

async function decodePreview(blob: Blob, signal: AbortSignal): Promise<string> {
  const src = URL.createObjectURL(blob), image = new Image(); image.src = src;
  let abort: (()=>void) | undefined;
  try {
    await Promise.race([image.decode(),new Promise<never>((_,reject)=>{
      abort = () => { image.src = ""; reject(new Error("aborted")); };
      signal.addEventListener("abort",abort,{once:true}); if (signal.aborted) abort();
    })]);
    if (signal.aborted) throw new Error("aborted"); return src;
  }
  catch (error) { URL.revokeObjectURL(src); throw error; }
  finally { if (abort) signal.removeEventListener("abort",abort); }
}

export function useLivePreview(state: ObservatoryState | null, stale: boolean, enabled: boolean) {
  const [preview,setPreview] = useState<PreviewState>({runId:"",image:null,loading:false,unavailable:false});
  const stream = useRef<LivePreviewStream | null>(null);
  useEffect(() => {
    const current = new LivePreviewStream({publish:setPreview,prepare:decodePreview,release:src=>URL.revokeObjectURL(src)});
    stream.current = current;
    const timer = setInterval(()=>void current.tick(),1000);
    return () => { clearInterval(timer); current.close(); if (stream.current === current) stream.current = null; };
  },[]);
  useEffect(() => {
    const runId = state?.mode === "live" ? state.run?.id || "" : "";
    stream.current?.update(runId,enabled ? previewRequestFor(state,stale) : null);
    void stream.current?.tick();
  },[state,stale,enabled]);
  const runId = state?.mode === "live" ? state.run?.id || "" : "";
  const pause = () => stream.current?.update(runId,null);
  // A different run must never render an old frame, even before effects run.
  return {...(preview.runId === runId ? preview : {runId,image:null,loading:false,unavailable:false}),pause};
}
