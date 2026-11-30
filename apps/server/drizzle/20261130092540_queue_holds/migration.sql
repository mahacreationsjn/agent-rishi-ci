ALTER TABLE `queued_messages` ADD `kind` text;--> statement-breakpoint
ALTER TABLE `queued_messages` ADD `order_key` integer;--> statement-breakpoint
ALTER TABLE `queued_messages` ADD `held_by` text;--> statement-breakpoint
ALTER TABLE `queued_messages` ADD `uncertain` integer DEFAULT false NOT NULL;