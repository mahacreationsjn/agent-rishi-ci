CREATE TABLE `execution_targets` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`is_builtin` integer DEFAULT false NOT NULL,
	`workspace_root` text NOT NULL,
	`config_json` text,
	`vault_secret_id` text,
	`state` text DEFAULT 'ready' NOT NULL,
	`isolation_level` text DEFAULT 'app_guard_only' NOT NULL,
	`sandbox_capability` text,
	`last_checked_at` text,
	`last_error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `execution_target_id` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `workspace_root_override` text;--> statement-breakpoint
INSERT OR IGNORE INTO `execution_targets` (`id`, `name`, `kind`, `is_builtin`, `workspace_root`, `config_json`, `vault_secret_id`, `state`, `isolation_level`, `sandbox_capability`, `last_checked_at`, `last_error`, `created_at`, `updated_at`) VALUES ('local', 'This machine', 'local', 1, '~/.agent-rishi/workspaces', NULL, NULL, 'ready', 'app_guard_only', NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));--> statement-breakpoint
INSERT OR IGNORE INTO `execution_targets` (`id`, `name`, `kind`, `is_builtin`, `workspace_root`, `config_json`, `vault_secret_id`, `state`, `isolation_level`, `sandbox_capability`, `last_checked_at`, `last_error`, `created_at`, `updated_at`) VALUES ('docker', 'Docker', 'docker', 1, '/workspace', NULL, NULL, 'ready', 'container_isolation', NULL, NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));--> statement-breakpoint
UPDATE `projects` SET `execution_target_id` = `execution_backend` WHERE `execution_backend` IN ('local', 'docker');
