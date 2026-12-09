import type { LabelRequest } from "@common/api.ts";
import { isSerial } from "@common/validate.ts";
import { HttpError } from "../app.ts";
import type { Stores } from "../db/index.ts";
import { jsonResponse, type Router } from "../http.ts";

const MAX_LABEL_LENGTH = 64;

export function registerLabelRoutes(
  router: Router,
  stores: Stores,
  isAttached: (serial: string) => boolean,
  onChange: (serial: string) => void,
): void {
  router.coreRoute("GET", "/api/devices/labels", "auth", () => jsonResponse(stores.labels.all()));

  router.coreRoute("PUT", "/api/devices/labels", "auth", async (ctx) => {
    const body = await ctx.json<Partial<LabelRequest>>();
    if (!isSerial(body?.serial)) throw new HttpError(400, "invalid serial");
    if (typeof body.label !== "string") throw new HttpError(400, "label required");
    const label = body.label.trim();
    if (label.length > MAX_LABEL_LENGTH || [...label].some((ch) => ch.charCodeAt(0) < 0x20))
      throw new HttpError(400, "invalid label");
    // only a device that is attached, or one that already has a label (to change or clear it)
    if (!isAttached(body.serial) && stores.labels.all()[body.serial] === undefined)
      throw new HttpError(404, "unknown device");
    stores.labels.set(body.serial, label);
    onChange(body.serial);
    return jsonResponse(stores.labels.all());
  });
}
