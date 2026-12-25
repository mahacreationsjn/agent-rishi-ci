import { type RiskAssessment, risky } from "./assessment";

/**
 * Commands that stay installed and run later on their own (§11.2): a crontab, a scheduled task of
 * Windows, a job of launchd or systemd. They change the machine outside the worktree, so they ask
 * as a write there; listing them doesn't. What `at` and `batch` schedule is read on their input
 * and judged like any script (`./stdin-scripts`).
 */

/** `crontab`'s options that only show something: list, version, test a file's syntax. */
const SHOWS = /^-[lVT]$/;
/** `crontab`'s options that take a value: the user, the host of a cluster. */
const VALUED = /^-[uc]$/;

/** `schtasks` commands, `launchctl` and `systemctl` subcommands that set up what runs later. */
const SCHTASKS = /^[/-]{1,2}(create|change|delete|run)$/i;
const LAUNCHCTL = /^(submit|load|bootstrap|enable|setenv|config|unload|bootout|remove)$/;
const SYSTEMCTL =
  /^(enable|link|reenable|preset|edit|set-property|add-wants|add-requires|disable|mask)$/;
const PS_TASKS = /^(register|set|unregister|enable)-scheduledtask$|^(register|new)-scheduledjob$/;

/** The verdict on a scheduler and its `args`; undefined for any other program, or a listing. */
export function scheduleChange(bin: string, args: readonly string[]): RiskAssessment | undefined {
  const asks = risky("outside_worktree", `Sets up commands that run later on their own (${bin})`);
  const first = args.find((a) => !a.startsWith("-"));
  switch (bin) {
    case "crontab": {
      const words = args.filter((a, i) => !VALUED.test(a) && !VALUED.test(args[i - 1] ?? ""));
      if (words.some((a) => SHOWS.test(a))) return undefined;
      return risky("outside_worktree", "Changes the user's crontab, which runs commands later");
    }
    case "schtasks":
      return args.some((a) => SCHTASKS.test(a)) ? asks : undefined;
    case "launchctl":
      return first !== undefined && LAUNCHCTL.test(first) ? asks : undefined;
    case "systemd-run":
      return asks;
    case "systemctl":
      return first !== undefined && SYSTEMCTL.test(first) ? asks : undefined;
    default:
      return PS_TASKS.test(bin) ? asks : undefined;
  }
}
