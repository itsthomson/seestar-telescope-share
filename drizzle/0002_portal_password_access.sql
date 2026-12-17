CREATE TABLE `portal_auth` (
  `id` text PRIMARY KEY NOT NULL,
  `owner_id` text NOT NULL,
  `shared_hash` text NOT NULL,
  `owner_hash` text NOT NULL,
  `recovery_ciphertext` text NOT NULL,
  `shared_version` integer NOT NULL,
  `owner_version` integer NOT NULL,
  `created_at` integer NOT NULL,
  `migration_closed_at` integer
);
