CREATE TABLE `global_mod_blacklist` (
	`workshop_id` text PRIMARY KEY NOT NULL,
	`mod_name` text,
	`reason` text DEFAULT '' NOT NULL,
	`created_by` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
