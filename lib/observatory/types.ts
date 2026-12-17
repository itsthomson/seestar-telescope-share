export type Role = "owner" | "operator" | "viewer";
export type Mode = "simulator" | "live";
export type CaptureImageSource = "verified_preview" | "native_archive";
export type ReferenceImage = { url: string; sourceUrl: string; author: string; telescope: string; license: string; licenseUrl: string; fieldDescription?: string };
export type ObservingWindow = { startsAt: string; endsAt: string };
export type Target = {
  id: string; name: string; catalog: string; type: string; description: string;
  raHours: number; decDegrees: number; imageUrl: string; minimumMinutes: number; altitudeDegrees?: number; visible?: boolean;
  referenceImage?: ReferenceImage;
  aliases?: string[]; sourceType?: string; constellation?: string;
  magnitude?: number | null; magnitudeBand?: string; majorAxisArcminutes?: number | null; minorAxisArcminutes?: number | null;
  captureSupported?: boolean; captureReason?: string; visibilityReason?: string; observableTonight?: boolean;
  observingWindows?: ObservingWindow[];
  positionUpdatedAt?: string; maximumAltitudeDegrees?: number;
};
export type ObservatoryUser = { id: string; name: string; email: string; role: Role };
export type PublicObservatoryUser = Omit<ObservatoryUser,"email">;
export type PortalCredentials = { sharedPassword: string; ownerPassword: string; shareUrl: string };
export type Lease = { holderId: string; holderName: string; expiresAt: string; generation: number };
export type RoofReason = "safe" | "roof_unsafe" | "roof_feed_unavailable" | "roof_feed_stale";
export type Roof = { status: "open" | "closed" | "unknown"; updatedAt: string; source: string; ageSeconds: number; reason?: RoofReason; checkedAt?: string | null; sensorUpdatedAt?: string | null };
export type Connection = { status: "connected" | "disconnected" | "unconfigured" | "unknown"; detail: string; checkedAt: string; reason?: "starfront_network_required"; phase?: "connecting" | "releasing" | "released" | "failed" };
export type ObservingRun = {
  id: string; targetId: string; targetName: string; requestedBy: string;
  state: "slewing" | "focusing" | "stacking" | "observing" | "completed" | "stopped" | "unknown";
  durationMinutes: number; startedAt: string; endsAt: string; elapsedSeconds: number;
  remainingSeconds: number; exposureSeconds: number; frames: number; mode: Mode;
  previewUrl: string; generation: number;
  previewEnabled?: boolean; previewAvailable?: boolean; previewFresh?: boolean; previewObservedAt?: string;
  previewFrames?: number; previewFrameStart?: number; previewRevision?: string;
};
export type Capture = {
  id: string; targetId: string; targetName: string; capturedAt: string;
  durationSeconds: number; frames: number; requestedBy: string; mode: Mode;
  /** Telescope-reported session progress; not an exact frame count for the saved pixels. */
  observedFrames?: number;
  previewUrl: string; downloadUrl: string; imageSource?: CaptureImageSource;
};
export type AuditEntry = { id: string; actor: string; action: string; detail: string; createdAt: string };
export type Member = { email: string; name: string; role: Role; invitedAt: string };
export type ObservatoryState = {
  mode: Mode; user: PublicObservatoryUser; lease: Lease | null; leaseGeneration: number;
  queue: { userId: string; name: string; joinedAt: string }[];
  run: ObservingRun | null; captures: Capture[]; audit: AuditEntry[];
  roof: Roof; connection: Connection; targets: Target[]; members: Member[];
  stats: { captures: number; sessions: number; integrationMinutes: number };
  liveControlEnabled: boolean; serverTime: string;
};
export type ObservatoryAction =
  | { action: "acquire" | "takeover" | "join-queue" | "leave-queue"; idempotencyKey: string; generation?: number }
  | { action: "release"; generation: number; idempotencyKey: string; expectedRunId?: string | null }
  | { action: "reconnect"; generation: number; idempotencyKey: string }
  | { action: "start"; targetId: string; durationMinutes: number; generation: number; idempotencyKey: string }
  | { action: "stop"; generation: number; idempotencyKey: string; expectedRunId?: string }
  | { action: "roof"; status: "open" | "closed"; idempotencyKey: string }
  | { action: "invite"; email: string; role: "operator" | "viewer"; idempotencyKey: string }
  | { action: "revoke"; email: string; idempotencyKey: string };
