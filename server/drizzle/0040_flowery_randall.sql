CREATE TABLE `instance_mod_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`instance_id` text NOT NULL,
	`workshop_id` text NOT NULL,
	`content_sha256` text NOT NULL,
	`mod_version` text,
	`workshop_updated_at` text,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`archive_path` text NOT NULL,
	`last_good_boot_at` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `instance_mod_versions_lookup_idx` ON `instance_mod_versions` (`instance_id`,`workshop_id`,`created_at`);