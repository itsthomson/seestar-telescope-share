import { z } from "zod";
import type { ObservatoryState,PortalCredentials } from "@/lib/observatory/types";
import { normalizeRoofReason } from "../../lib/observatory/roof.ts";

const role = z.enum(["owner", "operator", "viewer"]);
const mode = z.enum(["simulator", "live"]);
const number = z.number().finite();
const referenceLink = z.string().url().refine(value => value.startsWith("https://"));
const referenceImage = z.object({
  url: z.string().min(1).refine(value => /^\/(?!\/)/.test(value) || value.startsWith("https://")),
  sourceUrl: referenceLink,author:z.string().min(1),telescope:z.string().min(1),license:z.string().min(1),licenseUrl:referenceLink,
  fieldDescription: z.string().min(1).optional(),
});
const observingWindow = z.object({startsAt:z.string().datetime(),endsAt:z.string().datetime()})
  .refine(window=>Date.parse(window.endsAt)-Date.parse(window.startsAt)>=300_000);
const targetSchema = z.object({
  id: z.string(), name: z.string(), catalog: z.string(), type: z.string(), description: z.string(),
  raHours: number.min(0).lt(24), decDegrees: number.min(-90).max(90), imageUrl: z.string(), minimumMinutes: number,
  altitudeDegrees: number.optional(), visible: z.boolean().optional(),
  referenceImage: referenceImage.optional(), aliases: z.array(z.string()).optional(),
  magnitude: number.nullable().optional(), magnitudeBand:z.string().optional(), majorAxisArcminutes: number.nullable().optional(),
  positionUpdatedAt:z.string().datetime().optional(), sourceType:z.string().optional(), constellation:z.string().optional(),
  captureSupported: z.boolean().optional(), captureReason: z.string().optional(),
  visibilityReason: z.string().optional(), observableTonight: z.boolean().optional(),
  observingWindows: z.array(observingWindow).max(4).optional(),
});

const catalogPageSchema = z.object({
  targets: z.array(targetSchema).max(48), total: z.number().int().nonnegative(),
  page: z.number().int().positive(), pageSize: z.number().int().min(1).max(48),
  site: z.object({ name: z.string(), latitudeDegrees: number.min(-90).max(90), longitudeDegrees: number.min(-180).max(180), minAltitudeDegrees: number.min(0).max(90) }),
  serverTime: z.string().datetime(), counts: z.record(z.number().int().nonnegative()).optional(),
}).refine(value => value.targets.length <= value.pageSize && value.targets.length <= value.total);
export type CatalogPage = z.infer<typeof catalogPageSchema>;

// Validate the complete response at the browser boundary. A malformed response
// should produce a reconnect message, not partially enable observing controls.
const stateSchema: z.ZodType<ObservatoryState,z.ZodTypeDef,unknown> = z.object({
  mode,
  user: z.object({ id: z.string(), name: z.string(), role }),
  lease: z.object({ holderId: z.string(), holderName: z.string(), expiresAt: z.string(), generation: number }).nullable(),
  leaseGeneration: number,
  queue: z.array(z.object({ userId: z.string(), name: z.string(), joinedAt: z.string() })),
  run: z.object({
    id: z.string(), targetId: z.string(), targetName: z.string(), requestedBy: z.string(),
    state: z.enum(["slewing", "focusing", "stacking", "observing", "completed", "stopped", "unknown"]),
    durationMinutes: number, startedAt: z.string(), endsAt: z.string(), elapsedSeconds: number,
    remainingSeconds: number, exposureSeconds: number, frames: number, mode,
    previewUrl: z.string(), generation: number,
    previewEnabled: z.boolean().optional(), previewAvailable: z.boolean().optional(), previewFresh: z.boolean().optional(), previewObservedAt: z.string().datetime({offset:true}).optional(),
    previewFrames: z.number().int().min(1).max(999_999).optional(), previewFrameStart: z.number().int().min(1).max(999_999).optional(),
    previewRevision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).nullable(),
  captures: z.array(z.object({
    id: z.string(), targetId: z.string(), targetName: z.string(), capturedAt: z.string(),
    durationSeconds: number, frames: number, requestedBy: z.string(), mode,
    observedFrames: z.number().int().min(1).max(100_000_000).optional(),
    previewUrl: z.string(), downloadUrl: z.string(), imageSource: z.enum(["verified_preview", "native_archive"]).optional(),
  })),
  audit: z.array(z.object({ id: z.string(), actor: z.string(), action: z.string(), detail: z.string(), createdAt: z.string() })),
  roof: z.object({ status: z.enum(["open", "closed", "unknown"]), updatedAt: z.string(), source: z.string(), ageSeconds: number, reason:z.preprocess(normalizeRoofReason,z.enum(["safe","roof_unsafe","roof_feed_unavailable","roof_feed_stale"]).optional()),checkedAt:z.string().nullable().optional(),sensorUpdatedAt:z.string().nullable().optional() }),
  connection: z.object({ status: z.enum(["connected", "disconnected", "unconfigured", "unknown"]), detail: z.string(), checkedAt: z.string(), reason: z.literal("starfront_network_required").optional(), phase: z.enum(["connecting", "releasing", "released", "failed"]).optional() }),
  targets: z.array(targetSchema),
  members: z.array(z.object({ email: z.string(), name: z.string(), role, invitedAt: z.string() })),
  stats: z.object({ captures: number, sessions: number, integrationMinutes: number }),
  liveControlEnabled: z.boolean(), serverTime: z.string(),
});

const errorSchema = z.object({ error: z.string().min(1) });
const actionResultSchema = z.object({ ok: z.literal(true), state: stateSchema });
const portalCredentialsSchema = z.object({sharedPassword:z.string().min(8).max(512),ownerPassword:z.string().min(12).max(512),shareUrl:z.string().url().refine(value=>/^https?:\/\//.test(value))});

export function parseCatalogPage(value: unknown): CatalogPage {
  const parsed = catalogPageSchema.safeParse(value);
  if (!parsed.success) throw new Error("The sky catalog response could not be verified. Try loading it again.");
  return parsed.data;
}

export function parsePortalCredentials(value:unknown):PortalCredentials {
  const parsed=portalCredentialsSchema.safeParse(value);
  if (!parsed.success) throw new Error("The observatory passwords could not be loaded. Try again.");
  return parsed.data;
}

export function responseError(value: unknown, fallback: string): string {
  const parsed = errorSchema.safeParse(value);
  return parsed.success ? parsed.data.error : fallback;
}

export function parseObservatoryState(value: unknown): ObservatoryState {
  const parsed = stateSchema.safeParse(value);
  if (!parsed.success) throw new Error("The observatory returned an invalid status response. Reconnect to try again.");
  return parsed.data;
}

export function parseActionState(value: unknown): ObservatoryState {
  const parsed = actionResultSchema.safeParse(value);
  if (!parsed.success) throw new Error("The command response could not be verified. Refresh the observatory state before trying another action.");
  return parsed.data.state;
}
