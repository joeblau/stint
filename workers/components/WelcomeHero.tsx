"use client";
import { useEffect, useRef } from "react";
import { Tv } from "lucide-react";
import { F1Account, launch } from "@/lib/launch";
import styles from "./WelcomeHero.module.css";

export default function WelcomeHero({ dismiss, reduced }: { dismiss(): void; reduced: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    element.querySelector("button")?.focus();
    return () => {
      window.clearTimeout(timer.current);
      element.close();
      if (previous instanceof HTMLElement && previous !== document.body) previous.focus();
      else document.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')?.focus();
    };
  }, []);
  function finish(login = false) {
    if (timer.current !== undefined) return;
    if (login) F1Account.login();
    void launch.completeOnboardingAsync();
    dialog.current!.dataset.leaving = "true";
    timer.current = window.setTimeout(dismiss, reduced ? 0 : 300);
  }
  return <dialog ref={dialog} aria-modal="true" aria-labelledby="welcome-title" data-testid="welcome-hero"
    className={styles.welcome} onCancel={event => { event.preventDefault(); finish(); }}
    onKeyDown={e => {
      if (e.key !== "Tab") return;
      const buttons = dialog.current!.querySelectorAll("button");
      e.preventDefault();
      buttons[document.activeElement === buttons[0] ? 1 : 0].focus();
    }}>
    <span className={styles.brand}>STINT</span>
    <div>
      <h1 id="welcome-title">Every lap. Live or replayed.</h1>
      <p>Explore historical races from OpenF1 or open your F1 account. Live timing requires a separate OpenF1 token in Settings.</p>
    </div>
    <div className={styles.actions}>
      <button data-testid="welcome-skip" onClick={() => finish()}>Watch historical data</button>
      <button data-testid="welcome-login" onClick={() => finish(true)}><Tv aria-hidden size={17} />Log in with F1 account</button>
    </div>
  </dialog>;
}
