CREATE TABLE `planning_runs` (
	`id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`status` text NOT NULL,
	`updated_at` text NOT NULL,
	`run` text NOT NULL,
	CONSTRAINT `fk_planning_runs_project_id_projects_id_fk` FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`)
);
--> statement-breakpoint
CREATE INDEX `planning_runs_project` ON `planning_runs` (`project_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `planning_runs_status` ON `planning_runs` (`status`,`updated_at`);