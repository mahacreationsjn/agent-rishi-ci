CREATE TABLE `project_checkout_folders` (
	`id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`path` text NOT NULL,
	`wsl_distro` text,
	`wsl_user` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `project_folder_sync_state` (
	`folder_id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`head_sha` text,
	`outcome` text,
	`reason` text,
	`message` text,
	`behind_count` integer,
	`first_behind_at` text,
	`behind_notified_at` text,
	`last_checked_at` text,
	`last_updated_at` text
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `keep_default_branch_updated` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `project_checkout_folders_project` ON `project_checkout_folders` (`project_id`);--> statement-breakpoint
CREATE INDEX `project_folder_sync_state_project` ON `project_folder_sync_state` (`project_id`);