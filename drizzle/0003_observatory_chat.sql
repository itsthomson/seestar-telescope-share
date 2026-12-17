CREATE TABLE `chat_messages` (
  `sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `id` text NOT NULL,
  `user_id` text NOT NULL,
  `author` text NOT NULL,
  `body` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chat_messages_id_unique` ON `chat_messages` (`id`);
--> statement-breakpoint
CREATE INDEX `chat_messages_user_time` ON `chat_messages` (`user_id`,`created_at`);
