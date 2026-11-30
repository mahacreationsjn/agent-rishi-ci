ALTER TABLE `usage_ledger` ADD `connection_id` text;
--> statement-breakpoint
-- Turns recorded before the column existed take the connection of their session; a turn whose
-- session is gone is marked unknown (''), so it is never counted as a CLI's own sign-in.
UPDATE `usage_ledger` SET `connection_id` = CASE
  WHEN EXISTS (SELECT 1 FROM `sessions` WHERE `sessions`.`id` = `usage_ledger`.`session_id`)
  THEN (SELECT `connection_id` FROM `sessions` WHERE `sessions`.`id` = `usage_ledger`.`session_id`)
  ELSE '' END;
