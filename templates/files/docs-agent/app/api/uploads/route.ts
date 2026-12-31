import { createUploadHandler } from "veryfront/embedding";
import { store } from "../../../store.ts";
import { authorize } from "../../../lib/authorize.ts";

export const maxBodySize = 10 * 1024 * 1024 + 64 * 1024;

export const { POST, GET, DELETE } = createUploadHandler(store, {
  auth: { authorize },
});
