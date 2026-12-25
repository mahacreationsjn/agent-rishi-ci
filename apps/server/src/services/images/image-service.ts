import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type {
  BudgetHold,
  BudgetTarget,
  ImageEngineSetting,
  ImageEnginesResponse,
  ImageTestRequest,
  ImageTestResponse,
  Session,
} from "@agent-rishi/contracts";
import {
  chooseImageEngine,
  type ImageEngine,
  type ImageEngineAvailability,
  type ImageEngineId,
  type ImageEngineRegistry,
  ImageGenerationError,
  imageInfo,
  readRealFile,
  resolveImageOutput,
} from "@agent-rishi/providers";
import type { SettingsStore } from "../../settings-store";
import type { FileReset } from "../../user-json-file";
import { type ArtifactService, MAX_ATTACHMENT_BYTES } from "../artifacts";
import { badRequest, errorMessage, ServiceError } from "../errors";
import type { SessionRepo } from "../sessions/repo";
import { sessionWorkdir } from "../sessions/workdir";
import type { WorkspaceFs } from "../workspace-fs/workspace-fs";
import { referencePath } from "./reference";
import { deliverImage, stageReferences } from "./remote-workspace";
import type { GenerateImagesRequest, GenerateImagesResult } from "./types";
import { ImageUsageStore } from "./usage";

/** Larger than any image an engine makes. */
const MAX_IMAGE_BYTES = 100 * 1024 * 1024;

const MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const AVAILABILITY_TTL_MS = 5 * 60_000;
const TEST_PROMPT =
  "A small flat illustration of a friendly fox sitting at a laptop, simple shapes.";

export interface ImageServiceDeps {
  registry: ImageEngineRegistry;
  mediaRefusal?: (engine: ImageEngine) => string | null;
  settings: SettingsStore;
  artifacts: ArtifactService;
  repo: SessionRepo;
  /** `<home>/image-usage.json`. */
  usageFile: string;
  /** Told when a damaged usage file was kept as a copy and today's counts reset. */
  onUsageReset?: (reset: FileReset) => void;
  /** `<home>/generated`: output for roles without a worktree and for the test button. */
  generatedDir: string;
  /**
   * An agent's workspace when it is on another runner's disk (§10): images are staged here and
   * written there through the runner. Undefined for the home runner's sessions.
   */
  remoteWorkspace?: (session: Session) => WorkspaceFs | undefined;
  /** The same for a session's folder on this disk. */
  localWorkspace: (session: Session) => WorkspaceFs;
  /** Budgets that stop a paid image now. */
  budgetGate?: (target: BudgetTarget) => BudgetHold[];
  /** Images an engine made, for the usage ledger. */
  recordUsage?: (session: Session, engine: ImageEngine, model: string, images: number) => void;
  /** Whether the session's agent has a temp folder of its own (the agent sandbox). */
  sandboxed?: (session: Session) => boolean;
  log?: (message: string) => void;
}

/**
 * Image generation for every agent (§12.5): picks the engine from Settings (with per-project
 * overrides), enforces the daily caps, writes into the session's worktree and stores every
 * image as an artifact. Availability is cached so the tool can be hidden synchronously.
 */
export class ImageService {
  private readonly usage: ImageUsageStore;
  private availability = new Map<ImageEngineId, ImageEngineAvailability>();
  private checkedAt = 0;
  private refreshing: Promise<boolean> | undefined;

  constructor(private readonly deps: ImageServiceDeps) {
    this.usage = new ImageUsageStore(deps.usageFile, undefined, deps.onUsageReset);
  }

  /** Global settings with the project's override applied. */
  effective(projectId: string | null | undefined) {
    const global = this.deps.settings.get().imageGeneration;
    const override = projectId ? global.projects[projectId] : undefined;
    return {
      engine: override?.engine ?? global.engine,
      defaultSize: override?.defaultSize ?? global.defaultSize,
      quality: override?.quality ?? global.quality,
      globalCap: global.dailyCap,
      projectCap: override?.dailyCap,
    };
  }

  /** Cached: can any configured engine run? Refreshes in the background when stale. */
  availableNow(projectId?: string | null): boolean {
    if (Date.now() - this.checkedAt > AVAILABILITY_TTL_MS) void this.refresh();
    const choices =
      projectId === undefined ? this.imageChoices() : [this.effective(projectId).engine];
    const engines = this.deps.registry.list();
    return choices.some(
      (choice) =>
        chooseImageEngine(choice, engines, this.availability, this.refusal).engine !== null,
    );
  }

  /** Forget the cached availability (settings or API keys changed) and re-check. */
  invalidate(): void {
    this.checkedAt = 0;
    void this.refresh();
  }

  refresh(): Promise<boolean> {
    this.refreshing ??= this.detectConfigured()
      .then((availability) => {
        this.availability = availability;
        this.checkedAt = Date.now();
        return [...availability.values()].some((status) => status.available);
      })
      .catch((error: unknown) => {
        this.deps.log?.(`images: detection failed: ${errorMessage(error)}`);
        this.availability.clear();
        this.checkedAt = Date.now();
        return false;
      })
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  async engines(projectId?: string): Promise<ImageEnginesResponse> {
    const detected = await this.deps.registry.detectAll();
    const eff = this.effective(projectId);
    const engines = this.deps.registry.list();
    const pick = chooseImageEngine(eff.engine, engines, detected, this.refusal);
    return {
      engines: engines.map((e) => {
        const refusal = this.refusal(e);
        return {
          id: e.id,
          label: e.label,
          available: !refusal && (detected.get(e.id)?.available ?? false),
          reason: refusal ?? detected.get(e.id)?.reason,
          requiresApiKey: e.capabilities.requiresApiKey,
          referenceImages: e.capabilities.referenceImages,
          exactSize: e.capabilities.exactSize,
          defaultModel: e.defaultModel,
        };
      }),
      active: pick.engine ? { engine: pick.engine.id } : { engine: null, reason: pick.reason },
      usage: this.usage.today(),
      dailyCap: Math.min(eff.globalCap, eff.projectCap ?? Number.POSITIVE_INFINITY),
    };
  }

  /** Run the `generate_image` tool for a session. */
  async generate(req: GenerateImagesRequest): Promise<GenerateImagesResult> {
    const session = this.deps.repo.get(req.sessionId);
    const eff = this.effective(session.projectId);
    const pick = await this.pick(eff.engine);
    if (!pick.engine) {
      if (pick.code === "policy") throw new ServiceError(403, "model_not_allowed", pick.reason);
      throw new ServiceError(409, "no_image_engine", pick.reason);
    }
    // Made in a folder of Agent Rishi's own, then written into the agent's workspace: what is in
    // there can change while the engine works. PMs, the orchestrator and agents that may not
    // write now (read-only, or planning) keep them there.
    const writes = req.role === "agent" && session.autonomy !== "read_only" && !session.planMode;
    const remote = writes ? this.deps.remoteWorkspace?.(session) : undefined;
    const workspace = writes ? (remote ?? this.deps.localWorkspace(session)) : undefined;
    const own = join(this.deps.generatedDir, session.id);
    const root = this.ensureDir(workspace ? join(own, `staged-${randomUUID()}`) : own);
    try {
      return await this.generateIn(req, session, pick.engine, eff, { workspace, remote, root });
    } finally {
      if (workspace) rmSync(root, { recursive: true, force: true });
    }
  }

  private async generateIn(
    req: GenerateImagesRequest,
    session: Session,
    engine: ImageEngine,
    eff: ReturnType<ImageService["effective"]>,
    to: { workspace?: WorkspaceFs; remote?: WorkspaceFs; root: string },
  ): Promise<GenerateImagesResult> {
    const { workspace, remote, root } = to;
    let target: { outputDir: string; fileStem: string };
    try {
      target = resolveImageOutput(root, req.outputPath);
    } catch (error) {
      throw badRequest(errorMessage(error), "invalid_output_path");
    }
    const references = remote
      ? await stageReferences(remote, root, req.referenceImages ?? [], MAX_ATTACHMENT_BYTES)
      : (req.referenceImages ?? []).map((p) =>
          referencePath(this.deps, session, realpathSync.native(sessionWorkdir(session)), p),
        );
    if (references.length > 0 && !engine.capabilities.referenceImages) {
      throw badRequest(`${engine.label} does not accept reference images`);
    }
    const refusal = this.refusal(engine);
    if (refusal) throw new ServiceError(403, "model_not_allowed", refusal);
    const [hold] = this.deps.budgetGate?.(imageTarget(session, engine)) ?? [];
    if (hold) throw new ServiceError(409, "budget_held", hold.reason);
    const count = req.count ?? 1;
    const caps = { global: eff.globalCap, project: eff.projectCap };
    this.usage.reserve(count, caps, session.projectId);
    // Counted as made until it is clear that none was: the engine may have been paid for more
    // than arrived here.
    let unused = 0;
    try {
      const result = await engine.generate({
        prompt: req.prompt,
        aspectRatio: req.aspectRatio,
        size: req.size ?? (req.aspectRatio ? undefined : eff.defaultSize),
        quality: req.quality ?? eff.quality,
        count,
        referenceImages: references,
        outputDir: target.outputDir,
        outputRoot: root,
        fileStem: target.fileStem,
        signal: req.signal,
      });
      unused = count - result.files.length;
      this.deps.recordUsage?.(session, engine, result.model, result.files.length);
      const images = [];
      for (const file of result.files) {
        const artifact = this.saveArtifact(file, session.projectId, session.id);
        const where = workspace
          ? await deliverImage(workspace, root, file)
          : { path: file, relativePath: null };
        images.push({ ...where, artifact });
      }
      return {
        images,
        engine: result.engine,
        model: result.model,
        revisedPrompt: result.revisedPrompt,
      };
    } catch (error) {
      if (madeNothing(error)) unused = count;
      throw toServiceError(error);
    } finally {
      this.usage.release(unused, session.projectId);
    }
  }

  /** The Settings "test" button. Never throws for engine failures; reports them instead. */
  async test(req: ImageTestRequest): Promise<ImageTestResponse> {
    const started = Date.now();
    const choice = req.engine ?? this.effective(req.projectId).engine;
    const pick = await this.pick(choice);
    const elapsed = () => Date.now() - started;
    if (!pick.engine) {
      return {
        ok: false,
        engine: null,
        durationMs: elapsed(),
        error: {
          code: pick.code === "policy" ? "model_not_allowed" : "no_image_engine",
          message: pick.reason,
        },
      };
    }
    const engine = pick.engine;
    if (req.generate === false) return { ok: true, engine: engine.id, durationMs: elapsed() };
    const eff = this.effective(req.projectId);
    const outputDir = this.ensureDir(join(this.deps.generatedDir, "test"));
    try {
      this.usage.reserve(1, { global: eff.globalCap, project: eff.projectCap }, null);
      const result = await engine.generate({
        prompt: req.prompt ?? TEST_PROMPT,
        aspectRatio: "1:1",
        quality: "low",
        count: 1,
        outputDir,
        outputRoot: outputDir,
        fileStem: `test-${Date.now()}`,
      });
      const file = result.files[0];
      if (!file) throw new ImageGenerationError("no_image", engine.id, "No image was returned");
      const artifact = this.saveArtifact(file, req.projectId ?? null, null);
      rmSync(file, { force: true });
      return { ok: true, engine: engine.id, model: result.model, durationMs: elapsed(), artifact };
    } catch (error) {
      if (madeNothing(error)) this.usage.release(1, null);
      const mapped = toServiceError(error);
      return {
        ok: false,
        engine: engine.id,
        durationMs: elapsed(),
        error: { code: mapped.code, message: mapped.message },
      };
    }
  }

  private readonly refusal = (engine: ImageEngine) => this.deps.mediaRefusal?.(engine) ?? null;

  private pick(choice: ImageEngineSetting) {
    return this.deps.registry.pickDefault({ engine: choice }, this.refusal);
  }

  private imageChoices(): ImageEngineSetting[] {
    const { engine, projects } = this.deps.settings.get().imageGeneration;
    const choices = new Set<ImageEngineSetting>([engine]);
    for (const o of Object.values(projects)) if (o.engine) choices.add(o.engine);
    return [...choices];
  }

  private async detectConfigured(): Promise<Map<ImageEngineId, ImageEngineAvailability>> {
    // Cache detection independently of the current profile and project.
    const choices = this.imageChoices();
    const engines = this.deps.registry
      .list()
      .filter((engine) => choices.includes("auto") || choices.includes(engine.id));
    return new Map(
      await Promise.all(engines.map(async (engine) => [engine.id, await engine.detect()] as const)),
    );
  }

  private saveArtifact(file: string, projectId: string | null, sessionId: string | null) {
    const bytes = readRealFile(file, MAX_IMAGE_BYTES);
    if (!imageInfo(bytes)) throw new ServiceError(502, "image_failed", "That is not an image");
    return this.deps.artifacts.save({
      bytes,
      name: basename(file),
      mediaType: MEDIA_TYPES[extname(file).toLowerCase()] ?? "image/png",
      kind: "image",
      projectId,
      sessionId,
    });
  }

  private ensureDir(dir: string): string {
    mkdirSync(dir, { recursive: true });
    return realpathSync.native(dir);
  }
}

/** Failures after which the engine surely made (and charged) nothing. */
const NOTHING_MADE: ReadonlySet<string> = new Set([
  "unavailable",
  "invalid_request",
  "auth",
  "rate_limited",
  "content_policy",
]);

const madeNothing = (error: unknown) =>
  error instanceof ImageGenerationError && NOTHING_MADE.has(error.code);

/** What budgets check before an image: the session's own, on the engine's key. */
function imageTarget(session: Session, engine: ImageEngine): BudgetTarget {
  return {
    projectId: session.projectId,
    role: session.role,
    connection: engine.capabilities.requiresApiKey
      ? `connection:image-${engine.id}`
      : `sign-in:${engine.id}`,
    sessionId: session.id,
    ...(session.team ? { team: session.team } : {}),
  };
}

function toServiceError(error: unknown): ServiceError {
  if (error instanceof ServiceError) return error;
  if (error instanceof ImageGenerationError) {
    const retry = error.details.retryAfter
      ? ` Try again after ${error.details.retryAfter.toISOString()}.`
      : "";
    const status = error.code === "invalid_request" || error.code === "content_policy" ? 400 : 502;
    return new ServiceError(status, `image_${error.code}`, `${error.message}${retry}`);
  }
  return new ServiceError(502, "image_failed", errorMessage(error));
}
