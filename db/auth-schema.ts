import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const authAccounts = sqliteTable("auth_accounts", {
  id: text("id").primaryKey(), email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(), passwordHash: text("password_hash").notNull(),
  createdAt: integer("created_at").notNull(),
});
export const authSessions = sqliteTable("auth_sessions", {
  tokenHash: text("token_hash").primaryKey(), userId: text("user_id").notNull(),
  credentialDigest: text("credential_digest").notNull(), grantVersion: integer("grant_version").notNull(),
  expiresAt: integer("expires_at").notNull(),
});
export const authInvites = sqliteTable("auth_invites", {
  tokenHash: text("token_hash").primaryKey(), email: text("email").notNull(),
  grantVersion: integer("grant_version").notNull(), expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"), consumedBy: text("consumed_by"),
});
export const authRateLimits = sqliteTable("auth_rate_limits", {
  key: text("key").primaryKey(), windowStart: integer("window_start").notNull(), attempts: integer("attempts").notNull(),
});
export const portalAuth = sqliteTable("portal_auth", {
  id: text("id").primaryKey(), ownerId: text("owner_id").notNull(),
  sharedHash: text("shared_hash").notNull(), ownerHash: text("owner_hash").notNull(),
  recoveryCiphertext: text("recovery_ciphertext").notNull(),
  sharedVersion: integer("shared_version").notNull(), ownerVersion: integer("owner_version").notNull(),
  createdAt: integer("created_at").notNull(), migrationClosedAt: integer("migration_closed_at"),
});
