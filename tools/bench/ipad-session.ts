export const entryPath = "/stint/race/2026/monza";

export function authorize(request: Request, origin: string, runId: string, session: string) {
  const url = new URL(request.url);
  if (url.origin !== origin) return false;
  if (request.method === "GET" && url.pathname === entryPath && url.searchParams.get("runId") === runId)
    return "launch";
  return request.headers.get("cookie")?.split(/;\s*/).includes(session) ? "session" : false;
}
