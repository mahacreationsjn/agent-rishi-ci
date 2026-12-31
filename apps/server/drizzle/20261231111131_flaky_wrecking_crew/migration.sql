CREATE TABLE `role_model_state` (
	`role` text NOT NULL,
	`provider` text NOT NULL,
	`target_key` text NOT NULL,
	`alias_key` text,
	`tracked_model` text,
	`tracked_cost` text,
	`last_working_model` text,
	`pending_offer_model` text,
	`deferred_by_budget` integer DEFAULT false NOT NULL,
	`last_notified_key` text,
	`updated_at` text NOT NULL,
	CONSTRAINT `role_model_state_pk` PRIMARY KEY(`role`, `provider`, `target_key`)
);
--> statement-breakpoint
ALTER TABLE `inbox_items` ADD `model_update` text;