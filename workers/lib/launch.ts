import { LAUNCH_LOCK, withCrossTabLock } from "./offline/lock";

export const F1Account = {
  loginURL: "https://account.formula1.com/#/en/login",
  login() { window.open(this.loginURL, "_blank", "noopener,noreferrer"); },
};

const LAUNCH_COUNT_KEY = "app-launch-count";
const ONBOARDING_COMPLETED_KEY = "onboarding-completed";

type Store = Pick<Storage, "getItem" | "setItem">;

/** Construct once per page load. React StrictMode may mount the app shell twice. */
export class AppLaunchTracker {
  private first?: boolean;
  private pending?: Promise<boolean>;
  private memory = new Map<string, string>();
  private memoryOnly = new Set<string>();
  constructor(private storage: () => Store = () => window.localStorage) {}
  private read(key: string): string | null {
    if (!this.memoryOnly.has(key)) {
      try {
        const value = this.storage().getItem(key);
        if (value !== null) this.memory.set(key, value);
        else this.memory.delete(key);
        return value;
      } catch {
        // Per-page memory fallback when storage access is blocked.
      }
    }
    return this.memory.get(key) ?? null;
  }
  private write(key: string, value: string) {
    this.memory.set(key, value);
    try {
      this.storage().setItem(key, value);
      this.memoryOnly.delete(key);
    } catch {
      /* Per-page memory fallback. */
      this.memoryOnly.add(key);
    }
  }
  private recordLaunchInLock(search: string): boolean {
    if (this.first !== undefined) return this.first;
    const params = new URLSearchParams(search);
    const next = this.launchCount + 1;
    this.write(LAUNCH_COUNT_KEY, String(next));
    const override = params.get("onboardingCompleted");
    const completed = override === "0" ? false : override === "1" || this.onboardingCompleted;
    return this.first = (params.get("launchCount") === "1" || next === 1) && !completed;
  }
  get launchCount() {
    const n = Number(this.read(LAUNCH_COUNT_KEY));
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  get onboardingCompleted() { return this.read(ONBOARDING_COMPLETED_KEY) === "true"; }
  recordLaunch(search = "") {
    return this.recordLaunchInLock(search);
  }
  recordLaunchAsync(search = ""): Promise<boolean> {
    if (this.first !== undefined) return Promise.resolve(this.first);
    if (this.pending) return this.pending;
    const run = withCrossTabLock(LAUNCH_LOCK, () => this.recordLaunchInLock(search))
      .catch(() => this.recordLaunchInLock(search))
      .finally(() => {
        if (this.pending === run) this.pending = undefined;
      });
    this.pending = run;
    return run;
  }
  completeOnboarding() {
    this.first = false;
    this.write(ONBOARDING_COMPLETED_KEY, "true");
  }
  completeOnboardingAsync(): Promise<void> {
    return withCrossTabLock(LAUNCH_LOCK, () => {
      this.completeOnboarding();
    }).catch(() => {
      this.completeOnboarding();
    });
  }
}
export const launch = new AppLaunchTracker();
