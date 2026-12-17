import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
export * from "./auth-schema";

export const observatory = sqliteTable("observatory", {
  id: text("id").primaryKey(), ownerId: text("owner_id").notNull(), ownerEmail: text("owner_email").notNull(),
  generation: integer("generation").notNull().default(0), holderId: text("holder_id"), holderName: text("holder_name"),
  leaseExpires: integer("lease_expires"), activeRunId: text("active_run_id"),
  roofStatus: text("roof_status").notNull().default("open"), roofUpdatedAt: integer("roof_updated_at").notNull(),
});
export const members = sqliteTable("members", {
  email: text("email").primaryKey(), userId: text("user_id"), name: text("name").notNull(), role: text("role").notNull(), invitedAt: integer("invited_at").notNull(),
});
export const queue = sqliteTable("queue", { userId: text("user_id").primaryKey(), name: text("name").notNull(), joinedAt: integer("joined_at").notNull() });
export const runs = sqliteTable("runs", {
  id: text("id").primaryKey(), targetId: text("target_id").notNull(), requestedById: text("requested_by_id").notNull(),
  requestedBy: text("requested_by").notNull(), state: text("state").notNull(), mode: text("mode").notNull(),
  startedAt: integer("started_at").notNull(), endsAt: integer("ends_at").notNull(), finishedAt: integer("finished_at"),
  durationMinutes: integer("duration_minutes").notNull(), generation: integer("generation").notNull(),
});
export const commands = sqliteTable("commands", {
  id: text("id").primaryKey(), userId: text("user_id").notNull(), fingerprint: text("fingerprint").notNull(),
  action: text("action").notNull(), status: text("status").notNull(), createdAt: integer("created_at").notNull(),
  errorCode: text("error_code"), errorMessage: text("error_message"),
});
export const audit = sqliteTable("audit", {
  id: text("id").primaryKey(), actorId: text("actor_id").notNull(), actor: text("actor").notNull(),
  action: text("action").notNull(), detail: text("detail").notNull(), createdAt: integer("created_at").notNull(),
});
export const chatMessages = sqliteTable("chat_messages", {
  sequence: integer("sequence").primaryKey({autoIncrement:true}),
  id: text("id").notNull().unique(), userId: text("user_id").notNull(), author: text("author").notNull(),
  body: text("body").notNull(), createdAt: integer("created_at").notNull(),
}, table=>[index("chat_messages_user_time").on(table.userId,table.createdAt)]);
