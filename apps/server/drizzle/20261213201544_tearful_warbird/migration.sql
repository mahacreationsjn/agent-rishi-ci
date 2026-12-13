CREATE TABLE `agent_memories` (
	`id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`agent_role` text NOT NULL,
	`memory_type` text NOT NULL,
	`source_task_id` text NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`keywords` text NOT NULL,
	`confidence` real DEFAULT 0.5 NOT NULL,
	`verification_status` text DEFAULT 'unverified' NOT NULL,
	`verification_evidence` text,
	`trust_source` text DEFAULT 'trusted' NOT NULL,
	`created_at` text NOT NULL,
	`last_used_at` text NOT NULL,
	`expires_at` text,
	`eligible_at` text,
	`version` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_memories_project_status` ON `agent_memories` (`project_id`,`verification_status`);--> statement-breakpoint
CREATE INDEX `agent_memories_project_role` ON `agent_memories` (`project_id`,`agent_role`);--> statement-breakpoint
CREATE INDEX `agent_memories_source_task` ON `agent_memories` (`source_task_id`);