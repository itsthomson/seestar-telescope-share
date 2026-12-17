"use client";

import { useEffect,useState,type FormEvent } from "react";
import { ArrowRight,Copy,Eye,EyeOff,Loader2,LockKeyhole,Users } from "lucide-react";
import { parsePortalCredentials,responseError } from "./api-contract";
import type { PortalCredentials } from "@/lib/observatory/types";

type PasswordKind="shared"|"owner";
export default function PortalSharing({includeOwnerPassword=false,needsOwnerSignIn=false,embedded=false,onNotice}:{includeOwnerPassword?:boolean;needsOwnerSignIn?:boolean;embedded?:boolean;onNotice?:(message:string)=>void}) {
  const [credentials,setCredentials]=useState<PortalCredentials|null>(null);
  const [shareUrl,setShareUrl]=useState("");
  const [visible,setVisible]=useState({shared:false,owner:false});
  const [busy,setBusy]=useState("");
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [newSharedPassword,setNewSharedPassword]=useState("");
  useEffect(()=>setShareUrl(window.location.origin),[]);
  function notify(message:string) {if(onNotice)onNotice(message);else setNotice(message);}
  async function loadCredentials() {
    if(credentials)return credentials;
    const response=await fetch("/api/auth/portal-credentials",{credentials:"same-origin",cache:"no-store",signal:AbortSignal.timeout(15000)});
    const value:unknown=await response.json();
    if(!response.ok)throw new Error(responseError(value,"The observatory passwords could not be loaded."));
    const parsed=parsePortalCredentials(value);
    setCredentials(parsed);setShareUrl(parsed.shareUrl);
    return parsed;
  }
  async function reveal(kind:PasswordKind) {
    if(busy)return;
    if(visible[kind]) {setVisible(old=>({...old,[kind]:false}));return;}
    setBusy(`view-${kind}`);setError("");setNotice("");
    try {await loadCredentials();setVisible(old=>({...old,[kind]:true}));}
    catch(failure){setError(failure instanceof Error ? failure.message : "The password could not be loaded.");}
    finally{setBusy("");}
  }
  async function copy(kind:PasswordKind|"link") {
    if(busy)return;
    setBusy(`copy-${kind}`);setError("");setNotice("");
    try {
      const value=kind === "link" ? shareUrl : (await loadCredentials())[kind === "shared" ? "sharedPassword" : "ownerPassword"];
      await navigator.clipboard.writeText(value);
      notify(kind === "link" ? "Observatory link copied." : kind === "shared" ? "Shared password copied." : "Owner password copied.");
    } catch(failure){setError(failure instanceof Error && failure.name !== "NotAllowedError" ? failure.message : "Copy is unavailable here. Show the password and select it to copy.");}
    finally{setBusy("");}
  }
  async function continueAsOwner() {
    if(busy)return;
    setBusy("continue");setError("");
    try {
      const keys=await loadCredentials();
      const response=await fetch("/api/auth/owner/login",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({password:keys.ownerPassword}),signal:AbortSignal.timeout(15000)});
      const value:unknown=await response.json();
      if(!response.ok)throw new Error(responseError(value,"Owner access could not be opened."));
      window.location.assign("/");
    } catch(failure){setError(failure instanceof Error ? failure.message : "Owner access could not be opened.");setBusy("");}
  }
  async function changeSharedPassword(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(busy)return;
    setBusy("change-shared");setError("");setNotice("");
    try {
      const response=await fetch("/api/auth/portal-credentials",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({sharedPassword:newSharedPassword}),signal:AbortSignal.timeout(15000)});
      const value:unknown=await response.json();
      if(!response.ok)throw new Error(responseError(value,"The shared password could not be changed."));
      setNewSharedPassword("");setCredentials(null);setVisible({shared:false,owner:false});
      notify("Shared password changed. Visitors will need to sign in again.");
    } catch(failure){setError(failure instanceof Error ? failure.message : "The shared password could not be changed.");}
    finally{setBusy("");}
  }
  function passwordField(kind:PasswordKind,label:string) {
    const value=credentials?.[kind === "shared" ? "sharedPassword" : "ownerPassword"] || "";
    return <div className="portal-field"><label className="field-label" htmlFor={`portal-${kind}-password`}>{label}</label><div className="portal-input-row"><input id={`portal-${kind}-password`} type={visible[kind] ? "text" : "password"} readOnly autoComplete="off" value={value} placeholder="Choose Show or Copy" onFocus={event=>event.target.select()}/><button className="button button-outline" disabled={Boolean(busy)} onClick={()=>void reveal(kind)} aria-label={`${visible[kind] ? "Hide" : "Show"} ${kind} password`}>{busy === `view-${kind}` ? <Loader2 size={13} className="spinning"/> : visible[kind] ? <EyeOff size={13}/> : <Eye size={13}/>} {visible[kind] ? "Hide" : "Show"}</button><button className="button button-outline" disabled={Boolean(busy)} onClick={()=>void copy(kind)} aria-label={`Copy ${kind} password`}>{busy === `copy-${kind}` ? <Loader2 size={13} className="spinning"/> : <Copy size={13}/>}Copy</button></div></div>;
  }
  return <section className={embedded ? "portal-sharing" : "portal-sharing panel access-panel"} aria-labelledby="portal-sharing-title">
    <div className="panel-heading"><div><p className="eyebrow">YOUR SHARED OBSERVATORY</p><h2 id="portal-sharing-title">Share the sky.</h2></div><Users size={19}/></div>
    <p className="settings-description">Share the link and shared password. Visitors can watch, join the queue and take a turn at the controls.</p>
    <div className="portal-fields">
      <div className="portal-field"><label className="field-label" htmlFor="portal-share-url">Observatory link</label><div className="portal-input-row"><input id="portal-share-url" readOnly value={shareUrl} onFocus={event=>event.target.select()} aria-label="Shared observatory link"/><button className="button button-outline" disabled={Boolean(busy) || !shareUrl} onClick={()=>void copy("link")}><Copy size={13}/>Copy</button></div></div>
      {passwordField("shared","Shared password")}
      {includeOwnerPassword && <><div className="portal-owner-key"><span><LockKeyhole size={13}/>Private owner access</span><p>Use this password for owner controls.</p></div>{passwordField("owner","Owner password")}</>}
    </div>
    {!needsOwnerSignIn && <form className="portal-password-form" onSubmit={changeSharedPassword}>
      <label className="field-label" htmlFor="portal-new-shared-password">New shared password</label>
      <div className="portal-input-row"><input id="portal-new-shared-password" type="password" value={newSharedPassword} onChange={event=>setNewSharedPassword(event.target.value)} autoComplete="new-password" minLength={8} maxLength={512} required disabled={Boolean(busy)} aria-describedby="portal-password-help"/><button type="submit" className="button button-outline" disabled={Boolean(busy) || newSharedPassword.length<8}>{busy === "change-shared" && <Loader2 size={13} className="spinning"/>}Change password</button></div>
      <p id="portal-password-help">Use at least 8 characters. Changing it signs out shared visitors. Finish any observation first.</p>
    </form>}
    {error && <p className="portal-error" role="alert">{error}</p>}
    {notice && <p className="portal-notice" role="status">{notice}</p>}
    {needsOwnerSignIn ? <button className="button button-primary full portal-continue" disabled={Boolean(busy)} onClick={()=>void continueAsOwner()}>{busy === "continue" ? <Loader2 size={14} className="spinning"/> : <ArrowRight size={14}/>}Open owner controls</button> : <a className="system-doc-link" href={includeOwnerPassword ? "/" : "/owner/access"}>{includeOwnerPassword ? "Back to the observatory" : "View private owner access"}<ArrowRight size={14}/></a>}
  </section>;
}
