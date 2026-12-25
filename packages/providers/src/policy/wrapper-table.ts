/** The programs that run another command, and how each reads its own words (`./wrappers`). */

export interface WrapperSpec {
  /** Short options that take a value (`-u root`, or attached, `-uroot`). */
  short?: string;
  /** Long options that take a value in the next word (`--user root`; `--user=root` needs none). */
  long?: readonly string[];
  /** Operands of its own before the command: `timeout`'s duration. */
  operands?: number;
  /** The option that names the folder the command runs in (`sudo -D dir`). */
  chdir?: { short?: string; long?: string };
  /** Options that make it describe a command instead of running it (`command -v git`). */
  describes?: string;
  /** Options start with `/` (Windows' `runas /user:x`). */
  slash?: boolean;
  /** Its words are one command line, which it hands a shell (`watch 'rm -rf x'`). */
  shell?: boolean;
  /** The option whose value is a command line for a shell (`su -c '…'`, `flock file -c '…'`). */
  command?: { short?: string; long: string };
  /**
   * The subcommands that run a command (`conda run`, `tmux new`): the first word that isn't an
   * option must be one, or it runs none.
   */
  sub?: readonly string[];
  /** It also takes the beginning of a subcommand (`tmux split`). */
  prefixes?: true;
  /** The options whose value is a file it writes itself (`time -o x`). */
  writes?: { short?: string; long?: string };
  /** The command comes only after `--` (`mise exec node@20 -- node x.js`). */
  dashes?: boolean;
}

const SUDO: WrapperSpec = {
  short: "ugChpDTrtUR",
  long: [
    "--user",
    "--group",
    "--close-from",
    "--host",
    "--prompt",
    "--chdir",
    "--command-timeout",
    "--role",
    "--type",
    "--other-user",
    "--chroot",
  ],
  chdir: { short: "D", long: "--chdir" },
};

/** Programs that run a command with other privileges. */
export const ELEVATORS = new Map<string, WrapperSpec>(
  Object.entries({
    sudo: SUDO,
    gsudo: SUDO,
    doas: { short: "uC" },
    pkexec: { long: ["--user"] },
    runas: { slash: true },
    // `su [options] [-] [user]`: only `-c` gives it a command.
    su: {
      short: "gGsw",
      long: ["--group", "--supp-group", "--shell", "--whitelist-environment"],
      command: { short: "c", long: "--command" },
    },
  }),
);

/** Programs that run a command as it is. */
export const WRAPPERS = new Map<string, WrapperSpec>(
  Object.entries({
    command: { describes: "vV" },
    builtin: {},
    exec: { short: "a" },
    nohup: {},
    setsid: {},
    time: {
      short: "of",
      long: ["--output", "--format"],
      writes: { short: "o", long: "--output" },
    },
    timeout: { short: "sk", long: ["--signal", "--kill-after"], operands: 1 },
    nice: { short: "n", long: ["--adjustment"] },
    ionice: { short: "cnpPu", long: ["--class", "--classdata", "--pid", "--pgid", "--uid"] },
    stdbuf: { short: "ioe", long: ["--input", "--output", "--error"] },
    // The first word is the applet: `busybox rm -rf x`.
    busybox: {},
    toybox: {},
    // `shx rm -rf x` runs the shell command it names.
    shx: {},
    unbuffer: {},
    // `flock [options] file command…`, or `flock file -c 'command line'`.
    flock: {
      short: "wE",
      long: ["--wait", "--timeout", "--conflict-exit-code"],
      operands: 1,
      command: { short: "c", long: "--command" },
    },
    chroot: { long: ["--userspec", "--groups"], operands: 1 },
    strace: {
      short: "abeEIoOpPsSuUX",
      long: ["--output", "--trace", "--attach", "--user"],
      writes: { short: "o", long: "--output" },
    },
    ltrace: {
      short: "aAbeDlnopsux",
      long: ["--output"],
      writes: { short: "o", long: "--output" },
    },
    // What a process may do or use: privileges, limits, scheduling, memory, machine.
    setpriv: {
      long: [
        ...["--ambient-caps", "--bounding-set", "--egid", "--euid", "--regid", "--reuid"],
        ...["--rgid", "--ruid", "--groups", "--inh-caps", "--pdeathsig", "--securebits"],
        ...["--selinux-label", "--apparmor-profile", "--landlock-access", "--landlock-rule"],
        ...["--seccomp-filter", "--ptracer"],
      ],
    },
    prlimit: { short: "po", long: ["--pid", "--output"] },
    // `chrt [options] priority command`.
    chrt: {
      short: "TPD",
      long: ["--sched-runtime", "--sched-period", "--sched-deadline"],
      operands: 1,
    },
    setarch: { operands: 1 },
    linux32: {},
    linux64: {},
    numactl: {
      short: "imNCpP",
      long: ["--interleave", "--membind", "--cpunodebind", "--physcpubind", "--preferred"],
    },
    "systemd-run": {
      short: "HMpEut",
      long: [
        ...["--host", "--machine", "--property", "--setenv", "--unit", "--description", "--slice"],
        ...["--service-type", "--uid", "--gid", "--nice", "--working-directory", "--on-active"],
        ...["--on-boot", "--on-calendar", "--timer-property", "--path-property"],
      ],
    },
    "xvfb-run": {
      short: "efnpsw",
      long: ["--error-file", "--auth-file", "--server-num", "--server-args", "--wait"],
    },
    caffeinate: { short: "tw" },
    "dbus-run-session": { long: ["--config-file", "--dbus-daemon"] },
    eatmydata: {},
    faketime: { short: "f", operands: 1 },
    proxychains: { short: "f" },
    proxychains4: { short: "f" },
    torsocks: {},
    rlwrap: { short: "bcCDefFgHlmMnNoOpPqrsStwz" },
    cpulimit: { short: "lepc", long: ["--limit", "--exe", "--pid"] },
    bwrap: { dashes: true },
    firejail: {},
    watch: { short: "n", long: ["--interval"], shell: true },
    taskset: { short: "c", long: ["--cpu-list"] },
    // `wsl [options] [--] command` hands its words to the distribution's shell.
    wsl: {
      short: "du",
      long: ["--distribution", "--distribution-id", "--user", "--cd", "--shell-type"],
      chdir: { long: "--cd" },
      shell: true,
    },
    // Environments that run a command: `conda run -n env cmd`, `pipenv run cmd`, `hatch run cmd`,
    // `direnv exec dir cmd`, `doppler run -- cmd`, `mise exec node@20 -- cmd`.
    conda: {
      sub: ["run"],
      short: "np",
      long: ["--name", "--prefix", "--cwd"],
      chdir: { long: "--cwd" },
    },
    pipenv: { sub: ["run"] },
    hatch: {
      sub: ["run"],
      short: "ep",
      long: ["--env", "--project", "--data-dir", "--cache-dir", "--config"],
    },
    direnv: { sub: ["exec"], operands: 1 },
    doppler: {
      sub: ["run"],
      short: "pc",
      long: [
        "--project",
        "--config",
        "--token",
        "--fallback",
        "--mount",
        "--mount-format",
        "--mount-template",
        "--name-transformer",
        "--scope",
        "--api-host",
        "--configuration",
      ],
      command: { long: "--command" },
    },
    mise: {
      sub: ["exec", "x"],
      dashes: true,
      short: "CEj",
      long: ["--cd", "--env", "--jobs"],
      chdir: { short: "C", long: "--cd" },
      command: { short: "c", long: "--command" },
    },
    // Run by root to switch to another user: `runuser -u user [--] command`, su's
    // `runuser user -c '…'`, `gosu user[:group] command`.
    runuser: {
      short: "ugGsw",
      long: ["--user", "--group", "--supp-group", "--shell", "--whitelist-environment"],
      command: { short: "c", long: "--command" },
    },
    gosu: { operands: 1 },
    "cross-env": {},
    "cross-env-shell": { shell: true },
    fakeroot: { short: "lisb", long: ["--lib", "--faked"] },
    unshare: {
      short: "SGRw",
      long: [
        "--propagation",
        "--setgroups",
        "--setuid",
        "--setgid",
        "--root",
        "--wd",
        "--map-user",
        "--map-group",
        "--map-users",
        "--map-groups",
        "--monotonic",
        "--boottime",
      ],
      chdir: { short: "w", long: "--wd" },
    },
    // `script -c 'command' [file]`, or the BSD form `script [-q] file command…`.
    script: {
      short: "EIOBTmotF",
      long: ["--echo", "--log-in", "--log-out", "--log-io", "--log-timing", "--logging-format"],
      operands: 1,
      command: { short: "c", long: "--command" },
    },
    // `tmux new -d 'command'`, and the other subcommands that start a shell command.
    tmux: {
      sub: ["new", "new-session", "new-window", "neww", "split-window", "splitw"],
      prefixes: true,
      short: "cefFnpstxylLST",
      chdir: { short: "c" },
      shell: true,
    },
    // `screen -dm command`, `screen -dmS name command`.
    screen: { short: "SceptshT" },
  }),
);
