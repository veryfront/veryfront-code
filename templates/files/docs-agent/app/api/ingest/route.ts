import { store } from "../../../store.ts";
import { authorize } from "../../../lib/authorize.ts";

export async function POST() {
  const authorization = authorize();
  if (authorization !== true) return authorization;
  await store.indexContentDir();
  return Response.json({ ok: true });
}
