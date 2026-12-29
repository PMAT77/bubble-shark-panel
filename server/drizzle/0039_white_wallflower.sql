ALTER TABLE `game_instances` ADD `mod_auto_update_config` text;--> statement-breakpoint
ALTER TABLE `game_instances` ADD `mod_auto_update_state` text;--> statement-breakpoint
ALTER TABLE `instance_mods` ADD `pinned` integer DEFAULT 0 NOT NULL;