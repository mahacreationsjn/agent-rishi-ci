// The installed app (this branch, built as 0.12.6) finds the published release by itself and updates to it.
import { spawn } from "node:child_process"; import { existsSync, readdirSync, readFileSync } from "node:fs"; import { homedir } from "node:os"; import { join } from "node:path";
const exe = process.argv[2], home = join(homedir(), ".agent-rishi-solo"), sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const T0 = Date.now(); const say = (...a) => console.log(`${((Date.now() - T0) / 1000).toFixed(0)}s`, ...a);
const log = () => { try { return readFileSync(join(home, "logs/desktop.log"), "utf8"); } catch { return ""; } };
const api = async (m, p, b) => { const { port } = JSON.parse(readFileSync(join(home, "server.json"), "utf8")); const r = await fetch(`http://127.0.0.1:${port}/api${p}`, { method: m, headers: { authorization: `Bearer ${readFileSync(join(home, "install-token"), "utf8").trim()}`, "content-type": "application/json" }, body: b && JSON.stringify(b), signal: AbortSignal.timeout(5000) }); return { s: r.status, j: await r.json().catch(() => null) }; };
const until = async (what, f, sec) => { const end = Date.now() + sec * 1000; while (Date.now() < end) { try { const v = await f(); if (v) { say("PASS", what, typeof v === "string" ? v : ""); return v; } } catch {} await sleep(1000); } say("FAIL", what); console.log(log().split("\n").slice(-40).join("\n")); process.exit(1); };
if (process.env.AGENT_RISHI_UPDATE_CHECK !== undefined) throw new Error("the switch must not be set");
spawn(exe, [], { detached: true, stdio: "ignore" }).unref();
const old = await until("the installed app runs", async () => { const h = await api("GET", "/health"); return h.j?.ok && h.j.version; }, 120);
const found = await until("it found the new version by itself", async () => { const u = (await api("GET", "/updates")).j; return u.updateAvailable && `${u.current} -> ${u.latest} (${u.mode})`; }, 60);
const notes = (await api("GET", `/updates/notes?version=${found.split(" ")[2]}`)); say("notes:", notes.s, String(notes.j?.body).slice(0, 80).replace(/\n/g, " "), notes.j?.url);
const i = await api("POST", "/updates/install", {}); say("Update now:", i.s, i.j?.state);
const now = await until("the new version answers after the restart", async () => { const h = await api("GET", "/health"); return h.j?.ok && h.j.version !== old && h.j.version; }, 240);
say(old, "->", now); console.log(log().split("\n").filter((l) => /updat|starting|quit/i.test(l)).slice(-14).join("\n")); console.log(existsSync(join(home, "agent-rishi.db")) ? "data kept" : "NO DATA"); if (process.argv[3]) console.log(readdirSync(process.argv[3]).join(" ")); process.exit(0);
