"use client";
import { useState } from "react";
import { ArrowRight, Loader2, LockKeyhole, Sparkles } from "lucide-react";
import styles from "./auth.module.css";

export default function AuthForm({ mode = "shared",configured = true }: { mode?: "shared" | "owner";configured?: boolean }) {
  const [name,setName]=useState("");
  const [password,setPassword]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const owner=mode === "owner";
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!owner && !name.trim()) {setError("Enter your name so everyone knows who is at the controls.");return;}
    setBusy(true); setError("");
    try {
      const response=await fetch(owner ? "/api/auth/owner/login" : "/api/auth/login",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify(owner ? {password} : {name:name.trim(),password}),signal:AbortSignal.timeout(15000)});
      const value:unknown=await response.json();
      if (!response.ok) throw new Error(value && typeof value === "object" && "error" in value && typeof value.error === "string" ? value.error : "Sign-in could not be completed.");
      setPassword(""); window.location.assign("/");
    } catch(failure) {setError(failure instanceof Error ? failure.message : "Sign-in could not be completed."); setBusy(false);}
  }
  return <main className={styles.page}>
    <div className={styles.stars} aria-hidden="true"/>
    <a className={styles.brand} href="/"><Sparkles size={26} strokeWidth={1.2}/><span>seestar <span className={styles.slash}>/</span> share</span></a>
    <section className={styles.card} aria-labelledby="auth-title">
      <span className={styles.icon}><LockKeyhole size={23} strokeWidth={1.3}/></span>
      <p className={styles.eyebrow}>{owner ? "OWNER ACCESS" : "YOUR SHARED OBSERVATORY"}</p>
      <h1 id="auth-title">{owner ? "Your observatory controls." : "A shared window to the sky."}</h1>
      <p id="auth-description" className={styles.description}>{!configured ? "The observatory is being prepared. Sign-in will be available shortly." : owner ? "Enter the owner password to manage sharing." : "Enter your name and the shared password. Everyone can see who is at the controls."}</p>
      {configured && <form onSubmit={submit} className={styles.form}>
        {!owner && <label htmlFor="portal-name">Your name<input id="portal-name" type="text" value={name} onChange={event=>setName(event.target.value)} autoComplete="name" maxLength={80} required disabled={busy} aria-describedby={error ? "auth-error" : "auth-description"} autoFocus/></label>}
        <label htmlFor="portal-password">{owner ? "Owner password" : "Password"}<input id="portal-password" type="password" value={password} onChange={event=>setPassword(event.target.value)} autoComplete="current-password" maxLength={512} required disabled={busy} aria-describedby={error ? "auth-error" : "auth-description"} autoFocus={owner}/></label>
        {error && <p id="auth-error" className={styles.error} role="alert">{error}</p>}
        <button disabled={busy || !password || (!owner && !name.trim())}>{busy ? <Loader2 size={16} className="spinning"/> : <ArrowRight size={16}/>} {busy ? "Opening…" : owner ? "Open owner controls" : "Open observatory"}</button>
      </form>}
      <a className={styles.link} href={owner ? "/login" : "/owner/login"}>{owner ? "Shared observatory access" : "Owner access"}</a>
    </section>
    <p className={styles.footer}>One telescope. A shared experience.</p>
  </main>;
}
