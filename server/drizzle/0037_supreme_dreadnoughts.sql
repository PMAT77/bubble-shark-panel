CREATE TABLE `world_templates` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`world_kind` text NOT NULL,
	`worldgen_preset` text NOT NULL,
	`rule_overrides_json` text DEFAULT '{}' NOT NULL,
	`worldgen_overrides_json` text DEFAULT '{}' NOT NULL,
	`created_by` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `world_templates_kind_updated_idx` ON `world_templates` (`world_kind`,`updated_at`);