CREATE TABLE `ai_chat_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`meta_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_ai_chat_messages_session` ON `ai_chat_messages` (`session_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `ai_chat_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`title` text NOT NULL,
	`mode` text DEFAULT 'local' NOT NULL,
	`profile_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_ai_chat_sessions_owner` ON `ai_chat_sessions` (`user_id`,`instance_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_ai_chat_sessions_instance` ON `ai_chat_sessions` (`instance_id`);--> statement-breakpoint
CREATE TABLE `ai_model_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`preset_id` text DEFAULT 'custom' NOT NULL,
	`protocol` text NOT NULL,
	`base_url` text NOT NULL,
	`api_key` text DEFAULT '' NOT NULL,
	`model` text NOT NULL,
	`allow_local_address` integer DEFAULT 0 NOT NULL,
	`use_system_proxy` integer DEFAULT 1 NOT NULL,
	`enable_tool_calling` integer DEFAULT 1 NOT NULL,
	`temperature` real DEFAULT 0.2 NOT NULL,
	`is_default` integer DEFAULT 0 NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
