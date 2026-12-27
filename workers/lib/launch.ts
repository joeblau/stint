export const F1Account = {
  loginURL: "https://account.formula1.com/#/en/login",
  login() { window.open(this.loginURL, "_blank", "noopener,noreferrer"); },
};

type Store = Pick<Storage, "getItem" | "setItem">;

/** Construct once per page load. React StrictMode may mount the app shell twice. */
export class AppLaunchTracker {
  private first?: boolean;
  private memory = new Map<string, string>();
  constructor(private storage: () => Store = () => window.localStorage) {}
  private read(key: string) {
    if (this.memory.has(key)) return this.memory.get(key);
    try { return this.storage().getItem(key); } catch { return null; }
  }
  private write(key: string, value: string) {
    this.memory.set(key, value);
    try { this.storage().setItem(key, value); } catch { /* Per-page memory fallback. */ }
  }
  get launchCount() {
    const n = Number(this.read("app-launch-count"));
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  get onboardingCompleted() { return this.read("onboarding-completed") === "true"; }
  recordLaunch(search = "") {
    if (this.first !== undefined) return this.first;
    const params = new URLSearchParams(search);
    const next = this.launchCount + 1;
    this.write("app-launch-count", String(next));
    const override = params.get("onboardingCompleted");
    const completed = override === "0" ? false : override === "1" || this.onboardingCompleted;
    return this.first = (params.get("launchCount") === "1" || next === 1) && !completed;
  }
  completeOnboarding() {
    this.first = false;
    this.write("onboarding-completed", "true");
  }
}
export const launch = new AppLaunchTracker();
