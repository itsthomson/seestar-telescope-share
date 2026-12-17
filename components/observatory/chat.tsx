"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader2, MessageCircle, Send } from "lucide-react";
import type { ChatMessage } from "../../lib/chat/types.ts";
import { parseChatPage, parseSentMessage } from "./chat-contract";
import { chatCursorAfter, mergeChatMessages, type ChatBatchSource } from "./chat-state";
import styles from "./chat.module.css";

const clock=new Intl.DateTimeFormat("en-US",{hour:"numeric",minute:"2-digit",timeZone:"America/Chicago"});
const day=new Intl.DateTimeFormat("en-US",{month:"short",day:"numeric",timeZone:"America/Chicago"});
async function failure(response:Response,fallback:string) {
  try { const value:unknown=await response.json();if(value&&typeof value==="object"&&"error" in value&&typeof value.error==="string")return value.error; }catch{}
  return fallback;
}

export default function ObservatoryChat({visible=true}:{visible?:boolean}) {
  const [messages,setMessages]=useState<ChatMessage[]>([]),[draft,setDraft]=useState("");
  const [loading,setLoading]=useState(true),[sending,setSending]=useState(false),[loadingEarlier,setLoadingEarlier]=useState(false);
  const [hasEarlier,setHasEarlier]=useState(false),[readError,setReadError]=useState(""),[sendError,setSendError]=useState("");
  const [expired,setExpired]=useState(false);
  const list=useRef<HTMLDivElement>(null),input=useRef<HTMLTextAreaElement>(null);
  const latest=useRef(0),atBottom=useRef(true),sendBusy=useRef(false),focusAfterSend=useRef(false);
  const pending=useRef<{id:string;text:string}|null>(null),sendController=useRef<AbortController|null>(null),historyController=useRef<AbortController|null>(null);
  const prepend=useRef<{height:number;top:number}|null>(null);
  const receive=useCallback((incoming:ChatMessage[],source:ChatBatchSource)=>{
    latest.current=chatCursorAfter(latest.current,incoming,source);
    setMessages(current=>mergeChatMessages(current,incoming));
  },[]);

  useEffect(()=>{
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;let initial=true,active=true;
    async function poll() {
      let delay=3000;
      try {
        if(document.visibilityState==="hidden")return;
        const response=await fetch(`/api/observatory/chat${initial?"":`?after=${latest.current}`}`,{credentials:"same-origin",cache:"no-store",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
        if(response.status===401){active=false;setExpired(true);setMessages([]);return;}
        if(!response.ok)throw new Error(await failure(response,"Chat is temporarily unavailable. Trying again shortly."));
        const page=parseChatPage(await response.json());
        if(controller.signal.aborted)return;
        if(initial)setHasEarlier(page.hasMore);
        receive(page.messages,initial?"initial":"poll");
        if(!initial&&page.hasMore)delay=100;
        initial=false;setReadError("");
      }catch(error){if(!controller.signal.aborted)setReadError(error instanceof Error?error.message:"Chat is temporarily unavailable.");delay=5000;}
      finally {if(!controller.signal.aborted){setLoading(false);if(active)timer=setTimeout(()=>void poll(),delay);}}
    }
    void poll();
    return ()=>{controller.abort();clearTimeout(timer);sendController.current?.abort();historyController.current?.abort();};
  },[receive]);
  useLayoutEffect(()=>{
    const element=list.current;if(!element||!visible)return;
    if(prepend.current){element.scrollTop=prepend.current.top+element.scrollHeight-prepend.current.height;prepend.current=null;}
    else if(atBottom.current)element.scrollTop=element.scrollHeight;
  },[messages,visible]);
  useEffect(()=>{
    if(!visible)focusAfterSend.current=false;
    if(visible&&!sending&&focusAfterSend.current){input.current?.focus();focusAfterSend.current=false;}
  },[visible,sending]);

  async function earlier() {
    if(loadingEarlier||!messages.length)return;
    const controller=new AbortController();historyController.current=controller;setLoadingEarlier(true);
    try {
      const response=await fetch(`/api/observatory/chat?before=${messages[0].sequence}`,{credentials:"same-origin",cache:"no-store",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
      if(response.status===401){setExpired(true);setMessages([]);return;}
      if(!response.ok)throw new Error(await failure(response,"Earlier messages could not be loaded."));
      const page=parseChatPage(await response.json());
      if(controller.signal.aborted)return;
      if(list.current)prepend.current={height:list.current.scrollHeight,top:list.current.scrollTop};
      atBottom.current=false;receive(page.messages,"history");setHasEarlier(page.hasMore);setReadError("");
    }catch(error){if(!controller.signal.aborted)setReadError(error instanceof Error?error.message:"Earlier messages could not be loaded.");}
    finally {if(!controller.signal.aborted)setLoadingEarlier(false);historyController.current=null;}
  }
  async function send() {
    const text=draft.replace(/\r\n?/g,"\n").trim();
    if(!text||text.length>2000||sendBusy.current||expired)return;
    sendBusy.current=true;focusAfterSend.current=true;setSending(true);setSendError("");
    const message=pending.current?.text===text?pending.current:{id:crypto.randomUUID(),text};pending.current=message;
    const controller=new AbortController();sendController.current=controller;
    try {
      const response=await fetch("/api/observatory/chat",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify(message),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
      if(response.status===401){setExpired(true);setMessages([]);return;}
      if(!response.ok)throw new Error(await failure(response,"Your message wasn’t confirmed. Try sending it again."));
      const sent=parseSentMessage(await response.json());
      if(sent.id!==message.id||sent.text!==message.text||!sent.mine)throw new Error("Your message wasn’t confirmed. Try sending it again.");
      if(controller.signal.aborted)return;
      atBottom.current=true;receive([sent],"sent");pending.current=null;setDraft("");
    }catch(error){if(!controller.signal.aborted)setSendError(error instanceof Error&&!["TimeoutError","TypeError"].includes(error.name)?error.message:"Your message wasn’t confirmed. Try sending it again.");}
    finally {sendBusy.current=false;if(!controller.signal.aborted)setSending(false);sendController.current=null;}
  }

  return <section id="observatory-chat" className={styles.panel} aria-label="Observatory chat">
      <header className={styles.header}><MessageCircle size={17} aria-hidden="true"/><div><h2>Observatory chat</h2><p>Everyone signed in · times in CT</p></div></header>
      <div ref={list} className={styles.messages} onScroll={()=>{const element=list.current;if(element)atBottom.current=element.scrollHeight-element.scrollTop-element.clientHeight<64;}}>
        {hasEarlier&&!expired&&<button className={styles.earlier} disabled={loadingEarlier} onClick={()=>void earlier()}>{loadingEarlier?"Loading…":"Earlier messages"}</button>}
        <div role="log" aria-label="Chat messages" aria-live="polite" aria-relevant="additions text">
          {!expired&&!messages.length&&<p className={styles.empty}>{loading?"Loading messages…":readError?"Messages will appear when chat reconnects.":"Say hello to the observatory."}</p>}
          {messages.map((message,index)=><div key={message.id}>
            {(index===0||day.format(new Date(messages[index-1].createdAt))!==day.format(new Date(message.createdAt)))&&<p className={styles.day}>{day.format(new Date(message.createdAt))}</p>}
            <article className={`${styles.message} ${message.mine?styles.mine:""}`}><div className={styles.byline}><strong>{message.author}{message.mine&&<span> · you</span>}</strong><time dateTime={message.createdAt} title={`${day.format(new Date(message.createdAt))}, ${clock.format(new Date(message.createdAt))} CT`}>{clock.format(new Date(message.createdAt))}</time></div><p>{message.text}</p></article>
          </div>)}
        </div>
      </div>
      {expired?<p className={styles.error}>Your session ended. <a href="/login">Sign in again</a> to chat.</p>:<>
        {readError&&<p className={styles.notice} role="status">{readError}</p>}
        <form className={styles.composer} aria-label="Send a chat message" onSubmit={event=>{event.preventDefault();void send();}}>
          <label htmlFor="chat-message" className="sr-only">Message the observatory</label>
          <textarea ref={input} id="chat-message" value={draft} maxLength={2000} rows={2} placeholder="Message everyone…" disabled={sending} onChange={event=>setDraft(event.target.value)} onKeyDown={event=>{if(event.key==="Enter"&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();void send();}}}/>
          <div className={styles.composerFooter}><span>{draft.length>1800?`${draft.length}/2,000`:"Shift + Enter for a new line"}</span><button className={styles.send} type="submit" disabled={sending||!draft.trim()}>{sending?<Loader2 size={14} className="spinning"/>:<Send size={14}/>}Send</button></div>
          {sendError&&<p className={styles.error} role="alert">{sendError}</p>}
        </form>
      </>}
  </section>;
}
