// Send the credential to its dedicated Worker synchronously, before loading
// any track data. The route can claim only that Worker, never the bearer.
let grant: { circuit: string; worker: Worker } | undefined;

function createLiveWorker() {
  return new Worker(new URL("./live.worker.ts", import.meta.url), { type: "module", name: "stint-live" });
}

export function authorizeLive(circuit: string, token: string, navigate: () => void, create = createLiveWorker) {
  if (!token) throw Error("Enter an OpenF1 live token.");
  const worker = create();
  grant = { circuit, worker };
  try {
    worker.postMessage({ token });
    navigate();
  } finally {
    if (grant?.worker === worker) {
      grant = undefined;
      worker.terminate();
    }
  }
}

export function claimLive(circuit: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!grant || grant.circuit !== circuit)
    throw Error("Connect with an OpenF1 live token in Settings to watch this race.");
  const { worker } = grant;
  grant = undefined;
  let available = true;
  const clear = () => worker.terminate();
  signal.addEventListener("abort", clear, { once: true });
  return () => {
    signal.throwIfAborted();
    if (!available) throw Error("Live timing authorization expired.");
    available = false;
    signal.removeEventListener("abort", clear);
    return worker;
  };
}
