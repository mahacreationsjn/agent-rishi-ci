CREATE TABLE `team_runs` (
	`id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`status` text NOT NULL,
	`updated_at` text NOT NULL,
	`run` text NOT NULL,
	CONSTRAINT `fk_team_runs_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD `team` text;--> statement-breakpoint
ALTER TABLE `usage_ledger` ADD `team_id` text;--> statement-breakpoint
ALTER TABLE `usage_ledger` ADD `team_run_id` text;--> statement-breakpoint
ALTER TABLE `usage_ledger` ADD `team_role_id` text;--> statement-breakpoint
CREATE INDEX `team_runs_project` ON `team_runs` (`project_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `team_runs_status` ON `team_runs` (`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `usage_ledger_team_run` ON `usage_ledger` (`team_run_id`,`team_role_id`);