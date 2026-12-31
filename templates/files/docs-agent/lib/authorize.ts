import { isLocalDevelopment } from "veryfront/server";

export function authorize(): true | Response {
  return isLocalDevelopment()
    ? true
    : Response.json({ error: "Forbidden" }, { status: 403 });
}
