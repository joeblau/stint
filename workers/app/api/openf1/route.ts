import { proxy } from "../../../lib/sync/proxy";

export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  return proxy(request);
}
