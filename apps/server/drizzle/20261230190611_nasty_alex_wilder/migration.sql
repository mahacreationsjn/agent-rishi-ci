CREATE TABLE `team_background` (
	`run_id` text NOT NULL,
	`position` integer NOT NULL,
	`path` text NOT NULL,
	`text` text NOT NULL,
	CONSTRAINT `team_background_pk` PRIMARY KEY(`run_id`, `position`)
);
