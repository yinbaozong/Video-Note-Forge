import { promises as fs } from "node:fs";
import path from "node:path";

import type { App } from "obsidian";
import { loadMermaid } from "obsidian";

import {
  bodyOnly,
  existingCover,
  findReusableArtifacts,
  isPatchCompatibleVersion,
  readFrameManifest,
  readNoteContract,
  readSkillVersion,
  validateArticlePlan,
  validateWritingResult,
  vaultRelative,
  type FrameManifest,
} from "./artifacts";
import { saveBrowserCookies, type BrowserCookie } from "./cookies";
import { mapPipelineFailure } from "./errors";
import { JobLogger, summarizeCaptionCapture } from "./job-log";
import { requestChatJson } from "./model-client";
import { jobLimitMs as scaledJobLimit, modelTimeoutMs } from "./model-budget";
import { bindTranscript, frontmatterValue, insertCoverAfterSummary, noteFilenameCandidates, resolveInsideVault, sanitizeNoteFilename, splitFrontmatter, updateFrontmatter } from "./note-utils";
import { PythonScriptRunner, timeoutErrorForScript, type ScriptRunResult } from "./process-runner";
import { parseDurationSeconds, planningPrompt, repairPrompt, writingPrompt } from "./prompts";
import { compactTranscript } from "./transcript-compact";
import { writingFingerprint, validateDiagrams, WRITING_RULE_VERSION } from "./writing-policy";
import { getApiKey, type YouTubeReaderSettings } from "./settings";
import type { PipelineResult, PipelineStage, PipelineStatus } from "./types";
import { videoAssetId } from "./video-identity";

const STANDARD_JOB_MS = 12 * 60 * 1000;
const DETAILED_JOB_MS = 18 * 60 * 1000;
const STANDARD_MODEL_MS = 240_000;
const WRITING_MODEL_MS = 360_000;
const STAGE_PERCENT: Record<string, number> = {
  credentials: 4,
  materials: 12,
  planning: 28,
  frames: 35,
  writing: 76,
  validation: 92,
  complete: 100,
};

export interface StartJobRequest {
  type: "start_job";
  request_id: string;
  url: string;
  video_title?: string;
  cookies?: BrowserCookie[];
  resume?: boolean;
  allow_asr?: boolean;
  force_asr?: boolean;
  approve_draft?: boolean;
  browser_transcript?: { status?: string; [key: string]: unknown };
}

export interface JobState {
  [key: string]: unknown;
  type: string;
  request_id: string;
  status: PipelineStatus;
  stage: PipelineStage;
  message: string;
  elapsed_seconds: number;
  progress_percent: number;
  video_title?: string;
  video_url?: string;
  output_dir?: string;
  note_path?: string;
  screenshot_dir?: string;
  screenshot_count?: number;
  code?: string;
  can_retry_asr?: boolean;
  can_resume?: boolean;
  can_approve?: boolean;
  result_stage?: string;
  technical_message?: string;
  topic?: string;
  writing_style?: string;
  generated_at?: string;
  caption_diagnostic?: string;
  resume_from?: string;
  log_path?: string;
  stage_elapsed_seconds?: number;
}

export interface JobManagerOptions {
  app: App;
  vaultBasePath: string;
  getSettings: () => YouTubeReaderSettings;
  persist: (state: JobState) => Promise<void>;
  openNote: (absolutePath: string) => Promise<void>;
  openSettings: () => void;
  validateApiKey: () => Promise<string>;
  initialState?: JobState;
}

class PipelineFailure extends Error {
  constructor(readonly result: PipelineResult) {
    super(String(result.message || result.code || "Pipeline failed"));
  }
}

export class JobManager {
  private state: JobState;
  private controller: AbortController | null = null;
  private runner = new PythonScriptRunner();
  private running: Promise<void> | null = null;
  private startedAt = 0;
  private stageStartedAt = 0;
  private timedOut = false;
  private jobLimitMs = STANDARD_JOB_MS;
  private baseJobLimitMs = STANDARD_JOB_MS;
  private hardTimeout: NodeJS.Timeout | null = null;
  private stageModelLimitMs = STANDARD_MODEL_MS;
  private frozenSettings: YouTubeReaderSettings | null = null;

  constructor(private readonly options: JobManagerOptions) {
    this.state = options.initialState || idleState();
  }

  get latest(): JobState {
    return { ...this.state };
  }

  async waitUntilSettled(): Promise<void> { await this.running; }

  active(): JobState | null {
    return this.state.status === "running" ? this.latest : null;
  }

  statusFor(requestId: string): JobState | null {
    return this.state.request_id === requestId ? this.latest : null;
  }

  async markInterruptedOnLoad(): Promise<void> {
    if (this.state.status !== "running") return;
    await this.setState({
      type: "error",
      status: "error",
      stage: "failed",
      code: "TASK_INTERRUPTED",
      message: "Obsidian 插件曾在任务运行时退出。可使用原视频链接和 resume:true 继续任务。",
      can_resume: true,
    });
  }

  async handleRpc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const type = String(payload.type || "");
    if (type === "start_job") return this.start(payload as unknown as StartJobRequest);
    if (type === "cancel_job") return this.cancel(String(payload.request_id || ""));
    if (type === "clear_job") {
      if (this.state.status === "running") throw new Error("ACTIVE_JOB_RUNNING: 请先停止当前任务。");
      this.state = idleState();
      await this.options.persist(this.state);
      return this.latest;
    }
    if (type === "open_note") {
      const note = String(payload.note_path || this.state.note_path || "");
      if (!note) throw new Error("NOTE_MISSING: 当前没有可打开的笔记。");
      await this.options.openNote(note);
      return { type: "opened", request_id: String(payload.request_id || ""), note_path: note };
    }
    if (type === "open_draft") {
      const draftPath = String(payload.draft_path || this.state.draft_path || "");
      if (!draftPath) throw new Error("DRAFT_MISSING: 当前没有可打开的草稿。");
      const reviewPath = await this.exposeDraftForReview(draftPath);
      try { await this.options.openNote(reviewPath); }
      catch (error) { throw new Error(`DRAFT_OPEN_FAILED: 待审副本已放到 ${reviewPath}，但 Obsidian 打开失败：${(error as Error).message}`); }
      return { type: "opened", request_id: String(payload.request_id || ""), note_path: reviewPath, draft_path: draftPath };
    }
    if (type === "open_settings") {
      this.options.openSettings();
      return { type: "settings_opened", request_id: String(payload.request_id || "") };
    }
    if (type === "validate_api_key") {
      const message = await this.options.validateApiKey();
      return {
        type: "api_key_valid",
        request_id: String(payload.request_id || ""),
        message,
      };
    }
    if (type === "get_settings") {
      const settings = this.options.getSettings();
      return {
        type: "settings",
        request_id: String(payload.request_id || ""),
        settings: {
          ...settings,
          current_model: settings.model,
          current_vault: this.options.vaultBasePath,
          plugin_version: "4.3.1",
          api_key_configured: hasApiKey(this.options.app),
        },
      };
    }
    throw new Error(`RPC_UNSUPPORTED: 不支持的 RPC 类型：${type}`);
  }

  async start(request: StartJobRequest): Promise<JobState & { active_request_id?: string }> {
    if (this.state.status === "running") {
      return { ...this.latest, type: "attached", active_request_id: this.state.request_id };
    }
    if (this.running) await this.running;
    if (!request.request_id || !isSupportedVideoUrl(request.url)) {
      throw new Error("VIDEO_URL_INVALID: 请提供有效的 YouTube 或 Bilibili 视频链接。");
    }
    this.startedAt = Date.now();
    this.stageStartedAt = this.startedAt;
    this.timedOut = false;
    this.controller = new AbortController();
    const settings = { ...this.options.getSettings() };
    this.frozenSettings = settings;
    this.baseJobLimitMs = settings.writingStyle === "detailed" ? DETAILED_JOB_MS : STANDARD_JOB_MS;
    this.jobLimitMs = this.baseJobLimitMs;
    this.state = {
      type: "accepted",
      request_id: request.request_id,
      status: "running",
      stage: "credentials",
      message: request.resume ? "正在检查上次任务的可复用素材。" : "正在保存浏览器 Cookie。",
      elapsed_seconds: 0,
      progress_percent: 2,
      video_title: request.video_title || "当前视频",
      video_url: request.url,
      output_dir: resolveInsideVault(this.options.vaultBasePath, settings.outputFolder),
      allow_asr: Boolean(request.allow_asr),
      can_resume: false,
      writing_style: settings.writingStyle,
      caption_diagnostic: request.browser_transcript?.status === "ok"
        ? `已读取 ${Array.isArray(request.browser_transcript.entries) ? request.browser_transcript.entries.length : 0} 段字幕（${String(request.browser_transcript.source || "").startsWith("browser:transcript-youtube") ? "页面文字稿" : "YouTube 字幕"}）`
        : [request.browser_transcript?.status, typeof request.browser_transcript?.diagnostic === "string" ? request.browser_transcript.diagnostic : ""].filter(Boolean).join(":"),
      log_path: resolveInsideVault(
        this.options.vaultBasePath,
        `${settings.outputFolder}/.reader-logs/${request.request_id}.jsonl`,
      ),
    };
    await this.options.persist(this.state);
    if (this.controller.signal.aborted) return this.latest;
    this.running = this.run(request).finally(() => {
      this.running = null;
      this.controller = null;
    });
    void this.running;
    return this.latest;
  }

  async cancel(requestId: string): Promise<JobState> {
    if (this.state.status !== "running") return this.latest;
    if (requestId && requestId !== this.state.request_id) return this.latest;
    this.controller?.abort();
    await this.runner.stop();
    await this.setState({
      type: "cancelled",
      status: "cancelled",
      stage: "cancelled",
      message: "任务已强制停止。",
      can_resume: true,
    });
    return this.latest;
  }

  async shutdown(): Promise<void> {
    if (this.state.status === "running") {
      await this.setState({
        type: "error",
        status: "error",
        stage: "failed",
        code: "TASK_INTERRUPTED",
        message: "Obsidian 已关闭，任务被中断，可在下次启动后继续。",
        can_resume: true,
      });
    }
    this.controller?.abort();
    await this.runner.stop();
  }

  private async run(request: StartJobRequest): Promise<void> {
    const signal = this.controller!.signal;
    this.armHardTimeout();
    const heartbeat = setInterval(() => void this.heartbeat(), 5_000);
    let finalTarget = "";
    let priorFinal: string | null = null;
    let stagingNote = "";
    let published = false;
    let credentialDirectory = "";
    const logger = new JobLogger(
      String(this.state.log_path),
      request.request_id,
      videoId(request.url),
    );
    try {
      const settings = this.frozenSettings || { ...this.options.getSettings() };
      const preferences = { writingStyle: settings.writingStyle, customWritingInstructions: settings.customWritingInstructions, allowAiExtensions: settings.allowAiExtensions };
      const apiKey = getApiKey(this.options.app);
      const skillVersion = await readSkillVersion(settings.skillDirectory);
      const contract = await readNoteContract(settings.skillDirectory);
      const styleFingerprint = writingFingerprint(preferences, contract);
      await logger.write({ event: "job_started", stage: "credentials", resume: Boolean(request.resume), model: settings.model });
      await logger.write({ event: "caption_capture", stage: "materials", caption_capture: summarizeCaptionCapture(request.browser_transcript) });
      await assertSkillScripts(settings.skillDirectory);
      const platform = new URL(request.url).hostname.endsWith("bilibili.com") ? "bilibili" : "youtube";
      const cookie = await saveBrowserCookies(request.cookies || [], platform, request.request_id);
      credentialDirectory = path.dirname(cookie.path);
      await this.progress("credentials", `已保存 ${cookie.count} 个 Cookie。`, 4);

      let material = await findReusableArtifacts(this.options.vaultBasePath, settings.outputFolder, request.url);
      await logger.write({ event: "artifact_lookup", stage: "materials", reused_materials: Boolean(material), resume: Boolean(request.resume) });
      if (!material) {
        if (request.approve_draft) throw new Error("DRAFT_MATERIALS_MISSING: 找不到可复用的字幕和截图，请改用「重新写作（复用素材）」。");
        await this.progress("materials", "正在提取元数据、字幕、SRT 和封面。", 12);
        const args = [
          request.url,
          `待命名 - ${videoId(request.url)}.md`,
          "--vault", this.options.vaultBasePath,
          "--output-dir", settings.outputFolder,
          "--cookies", cookie.path,
          "--deadline", String(Math.min(300, this.remainingSeconds())),
        ];
        const asrEngine = settings.asrEngine || "cloud";
        if (request.force_asr) args.push("--force-asr");
        if (request.allow_asr || request.force_asr || asrEngine !== "off") args.push("--allow-asr");
        if (asrEngine !== "off") args.push("--asr-engine", asrEngine);
        if (request.browser_transcript?.status === "ok") {
          const inputDir = resolveInsideVault(this.options.vaultBasePath, `${settings.outputFolder}/assets/${videoId(request.url)}`);
          await fs.mkdir(inputDir, { recursive: true });
          const inputPath = path.join(inputDir, "browser-transcript.json");
          await fs.writeFile(inputPath, JSON.stringify(request.browser_transcript), "utf8");
          args.push("--browser-transcript", inputPath);
        }
        const result = await this.runScript(settings, "extract_transcript.py", args, signal, 300_000, {
          DEEPSEEK_API_KEY: apiKey,
          DEEPSEEK_API_BASE: settings.apiBase,
        });
        const pipeline = requireSuccess(result);
        material = {
          note: requiredString(pipeline.note, "RESULT_NOTE_MISSING"),
          transcript: requiredString(pipeline.transcript, "RESULT_TRANSCRIPT_MISSING"),
        };
      } else {
        await this.progress("materials", "已复用上次任务的字幕、SRT 和草稿。", 24);
      }

      let manifestPath = material.manifest;
      let manifest: FrameManifest | null = null;
      if (manifestPath) {
        try {
          const candidate = await readFrameManifest(manifestPath);
          if (isPatchCompatibleVersion(candidate.skill_version, skillVersion) || /^4\.\d+\.\d+$/.test(candidate.skill_version)) manifest = candidate;
        } catch {
          manifestPath = undefined;
        }
      }
      const transcript = await fs.readFile(material.transcript, "utf8");
      const modelTranscript = compactTranscript(transcript);
      this.jobLimitMs = scaledJobLimit(this.baseJobLimitMs, modelTranscript.length);
      this.armHardTimeout();
      if (!manifest) {
        if (request.approve_draft) throw new Error("DRAFT_MATERIALS_MISSING: 找不到可复用的截图清单，请改用「重新写作（复用素材）」。");
        await this.progress("planning", "正在根据字幕生成文章大纲和画面证据计划。", 28);
        const prompt = planningPrompt(modelTranscript, contract, preferences);
        const plan = validateArticlePlan(await requestChatJson({
          ...prompt,
          apiBase: settings.apiBase,
          apiKey,
          model: settings.model,
          signal, timeoutMs: this.stageModelLimit(
            settings.writingStyle === "detailed" ? WRITING_MODEL_MS : STANDARD_MODEL_MS, prompt.user.length),
          stage: "planning", logger,
        }));
        const planDir = path.join(path.dirname(material.note), "assets", videoId(request.url));
        await fs.mkdir(planDir, { recursive: true });
        const planPath = path.join(planDir, `frame-plan-${request.request_id}.json`);
        await fs.writeFile(planPath, JSON.stringify(plan, null, 2), "utf8");

        await this.progress("frames", `正在定点抽取 ${plan.frames.length} 张关键画面。`, 35);
        const frameRun = await this.runScript(settings, "extract_frames.py", [
          request.url,
          "--plan", planPath,
          "--vault", this.options.vaultBasePath,
          "--output-dir", settings.outputFolder,
          "--note", material.note,
          "--cookies", cookie.path,
          "--deadline", String(Math.min(120, this.remainingSeconds())),
        ], signal, 120_000);
        const frameResult = requireSuccess(frameRun);
        manifestPath = requiredString(frameResult.manifest, "FRAME_MANIFEST_MISSING");
        manifest = await readFrameManifest(manifestPath);
      } else {
        await this.progress("frames", `已复用 ${manifest.frames.length} 张关键画面。`, 72);
      }

      await logger.write({
        event: "writing_artifacts_ready",
        stage: "writing",
        reused_manifest: Boolean(material.manifest),
        screenshot_count: manifest.frames.length,
      });
      await this.setState({
        screenshot_dir: path.dirname(manifestPath!),
        screenshot_count: manifest.frames.length,
        resume_from: "writing",
      });

      await this.progress("writing", `已获得 ${manifest.frames.length} 张关键画面，正在撰写中文学习笔记。`, 76);
      const vaultFrames = manifest.frames.map((frame) => ({
        ...frame,
        path: vaultRelative(this.options.vaultBasePath, frame.path),
        obsidian_embed: `![[${vaultRelative(this.options.vaultBasePath, frame.path)}]]`,
      }));
      const draftSource = await fs.readFile(material.note, "utf8");
      const cover = await existingCover(this.options.vaultBasePath, draftSource, manifestPath!);
      const srtPath = vaultRelative(this.options.vaultBasePath, material.transcript);
      const stagingDir = resolveInsideVault(this.options.vaultBasePath, `${settings.outputFolder}/.reader-drafts/${videoId(request.url)}`);
      await fs.mkdir(stagingDir, { recursive: true });
      const checkpointPath = path.join(stagingDir, "writing.json");
      let cachedWriting;
      if (request.resume) {
        try {
          const cached = JSON.parse(await fs.readFile(checkpointPath, "utf8"));
          if (cached.manifest === manifestPath && cached.version === skillVersion && cached.model === settings.model && cached.style_fingerprint === styleFingerprint) cachedWriting = cached.writing;
        } catch { /* No completed writing checkpoint yet. */ }
      }
      if (request.approve_draft) {
        const shownDraft = String(this.state.draft_path || "");
        const drafts = (await fs.readdir(stagingDir)).filter((entry) => entry.toLowerCase().endsWith(".md"));
        const candidates = await Promise.all(drafts.map(async (entry) => {
          const full = path.join(stagingDir, entry);
          return { full, mtime: (await fs.stat(full)).mtimeMs };
        }));
        candidates.sort((a, b) => b.mtime - a.mtime);
        const shownIsCurrent = shownDraft && candidates.some((item) => path.resolve(item.full) === path.resolve(shownDraft));
        const draftPath = shownIsCurrent ? shownDraft : (candidates[0]?.full || "");
        if (!draftPath || !(await pathExists(draftPath))) {
          throw new Error("DRAFT_MISSING: 找不到可发布的正文草稿，请改用「重新写作（复用素材）」。");
        }
        await this.progress("validation", "你已确认通过，正在复用素材并直接发布草稿。", 95);
        const draftName = path.basename(draftPath);
        let approvedTarget = "";
        for (const candidate of noteFilenameCandidates(draftName)) {
          const target = resolveInsideVault(this.options.vaultBasePath, `${settings.outputFolder}/${candidate}`);
          const existing = await readIfExists(target);
          const existingUrl = existing ? frontmatterValue(existing, "url") : "";
          if (existingUrl && existingUrl !== request.url) continue;
          approvedTarget = target;
          priorFinal = existing;
          break;
        }
        if (!approvedTarget) throw new Error("NOTE_FILENAME_CONFLICT: 同名笔记过多，无法选择可用文件名。");
        const reviewPath = draftReviewPath(draftPath);
        const source = await pathExists(reviewPath) ? reviewPath : draftPath;
        await fs.copyFile(source, approvedTarget);
        published = true;
        finalTarget = approvedTarget;
        if (source === reviewPath) await fs.unlink(reviewPath).catch(() => { /* Review copy cleanup is best effort. */ });
        let opened = false;
        if (settings.autoOpenNote) {
          try { await this.options.openNote(approvedTarget); opened = true; } catch { /* The note is still published. */ }
        }
        await this.setState({
          type: "complete",
          status: "ok",
          stage: "complete",
          message: "已按你的确认发布草稿（跳过自动校验）。",
          progress_percent: 100,
          note_path: approvedTarget,
          screenshot_dir: manifestPath ? path.dirname(manifestPath) : String(this.state.screenshot_dir || ""),
          screenshot_count: manifest?.frames.length || Number(this.state.screenshot_count || 0),
          note_opened: opened,
          can_resume: false,
          can_approve: false,
          approved_by_user: true,
          topic: String(this.state.topic || ""),
          generated_at: new Date().toISOString(),
          resume_from: "",
        });
        await logger.write({ event: "job_completed", stage: "complete", approved_by_user: true });
        return;
      }
      const prompt = writingPrompt(modelTranscript, contract, manifest, vaultFrames, preferences, parseDurationSeconds(frontmatterValue(draftSource, "duration")));
      const writing = validateWritingResult(cachedWriting || await requestChatJson({
        ...prompt,
        apiBase: settings.apiBase,
        apiKey,
        model: settings.model,
        signal, timeoutMs: this.stageModelLimit(WRITING_MODEL_MS, prompt.user.length),
        stage: "writing", logger,
      }));
      await fs.writeFile(checkpointPath, JSON.stringify({ manifest: manifestPath, version: skillVersion, model: settings.model, style_fingerprint: styleFingerprint, writing }), "utf8");
      const safeFilename = sanitizeNoteFilename(writing.filename);
      for (const candidate of noteFilenameCandidates(writing.filename)) {
        const target = resolveInsideVault(this.options.vaultBasePath, `${settings.outputFolder}/${candidate}`);
        const existing = await readIfExists(target);
        const existingUrl = existing ? frontmatterValue(existing, "url") : "";
        if (existingUrl && existingUrl !== request.url) continue;
        finalTarget = target;
        priorFinal = existing;
        break;
      }
      if (!finalTarget) throw new Error("NOTE_FILENAME_CONFLICT: 同名笔记过多，无法选择可用文件名。");
      stagingNote = path.join(stagingDir, safeFilename);
      const finalBody = insertCoverAfterSummary(
        bindTranscript(writing.body, srtPath),
        cover,
      );
      const finalSource = composeNote(draftSource, finalBody, {
        title: safeFilename.replace(/\.md$/i, ""),
        skill_version: skillVersion,
        quality_profile_version: "2",
        writing_rules: WRITING_RULE_VERSION,
        cover,
        topic: writing.topic,
        generated_at: new Date().toISOString(),
        writing_style: settings.writingStyle,
      });
      await fs.writeFile(stagingNote, finalSource, "utf8");
      await this.setState({ draft_path: stagingNote, screenshot_dir: path.dirname(manifestPath!), screenshot_count: manifest.frames.length });

      await this.progress("validation", "正在校验结构、深度、中文比例、截图和 SRT 链接。", 92);
      let validation = await this.validate(settings, stagingNote, signal);
      if (isRepairableValidation(validation)) {
        await this.progress("validation", "首次校验未通过，正在进行唯一一次正文修正。", 94);
        const repair = repairPrompt(
          bodyOnly(await fs.readFile(stagingNote, "utf8")),
          validation.results.at(-1)?.errors,
          contract,
          manifest,
          vaultFrames,
          safeFilename,
          preferences,
          modelTranscript,
        );
        const repaired = validateWritingResult(await requestChatJson({
          ...repair,
          apiBase: settings.apiBase,
          apiKey,
          model: settings.model,
          signal, timeoutMs: Math.min(this.stageModelLimit(WRITING_MODEL_MS, repair.user.length), this.remainingMs()),
          stage: "validation_repair", logger,
        }));
        const current = await fs.readFile(stagingNote, "utf8");
        const repairedBody = insertCoverAfterSummary(
          bindTranscript(repaired.body, srtPath),
          frontmatterValue(current, "cover"),
        );
        await fs.writeFile(stagingNote, composeNote(current, repairedBody, {}), "utf8");
        await fs.writeFile(checkpointPath, JSON.stringify({ manifest: manifestPath, version: skillVersion, model: settings.model, style_fingerprint: styleFingerprint, writing: repaired }), "utf8");
        validation = await this.validate(settings, stagingNote, signal);
      }
      try {
        requireSuccess(validation);
      } catch (error) {
        // A body that failed depth checks is not worth repairing again on resume: drop the
        // checkpoint so "继续上次任务" rewrites the article from the (reused) materials.
        if (needsRewrite(validation.results.at(-1)?.errors)) await fs.rm(checkpointPath, { force: true }).catch(() => undefined);
        throw error;
      }
      const validationWarnings = (validation.results.at(-1)?.warnings as Array<{ code?: string; message?: string }> | undefined) || [];
      if (validationWarnings.length) await logger.write({ event: "validation_warnings", stage: "validation", warnings: validationWarnings });
      await fs.copyFile(stagingNote, finalTarget);
      published = true;
      let noteOpened = false;
      if (settings.autoOpenNote) {
        try { await this.options.openNote(finalTarget); noteOpened = true; } catch { /* The validated file is still complete. */ }
      }
      if (path.basename(material.note).startsWith("待命名 -") && material.note !== finalTarget
          && frontmatterValue(draftSource, "url") === request.url) {
        await fs.unlink(material.note).catch(() => {});
      }
      await this.setState({
        type: "complete",
        status: "ok",
        stage: "complete",
        message: ["学习笔记已生成并通过校验。", ...validationWarnings.map((warning) => warning.message)].join(" "),
        progress_percent: 100,
        note_path: finalTarget,
        screenshot_dir: path.dirname(manifestPath!),
        screenshot_count: manifest.frames.length,
        note_opened: noteOpened,
        can_resume: false,
        topic: writing.topic,
        writing_style: settings.writingStyle,
        generated_at: new Date().toISOString(),
        resume_from: "",
      });
      await logger.write({ event: "job_completed", stage: "complete", screenshot_count: manifest.frames.length });
    } catch (error) {
      const draftReady = stagingNote ? await pathExists(stagingNote) : false;
      if (published && finalTarget) await restoreFile(finalTarget, priorFinal);
      if (this.state.status === "cancelled") return;
      if (this.state.code === "TASK_INTERRUPTED") return;
      if (error instanceof PipelineFailure) {
        const failure = mapPipelineFailure(error.result);
        await this.setState({
          type: "error",
          status: "error",
          stage: normalizeStage(String(failure.stage || this.state.stage)),
          code: failure.code,
          message: failure.message,
          can_retry_asr: failure.can_retry_asr,
          can_resume: true,
          result_stage: failure.stage,
          validation_errors: error.result.errors,
          draft_path: stagingNote || undefined,
          can_approve: draftReady,
          resume_from: String(failure.stage || this.state.stage),
        });
      } else {
        const failedStage = this.state.stage;
        const rawMessage = this.timedOut
          ? `任务超过 ${Math.round(this.jobLimitMs / 60000)} 分钟硬时限，已停止。`
          : String((error as Error).message || error);
        const message = errorCode(rawMessage) === "MODEL_TIMEOUT"
          ? `${rawMessage} ${modelTimeoutHint(String(failedStage))}`
          : rawMessage;
        await this.setState({
          type: "error",
          status: "error",
          stage: failedStage,
          code: this.timedOut ? "PIPELINE_TIMEOUT" : errorCode(message),
          message,
          can_resume: true,
          can_approve: draftReady,
          draft_path: stagingNote || undefined,
          result_stage: failedStage,
          technical_message: message,
          resume_from: String(failedStage),
        });
      }
      await logger.write({
        event: "job_failed",
        stage: String(this.state.stage),
        error_code: String(this.state.code || errorCode(String((error as Error).message || error))),
        error_message: String((error as Error).message || error),
      });
    } finally {
      clearTimeout(this.hardTimeout!);
      this.hardTimeout = null;
      clearInterval(heartbeat);
      if (credentialDirectory) await fs.rm(credentialDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async validate(settings: YouTubeReaderSettings, note: string, signal: AbortSignal): Promise<ScriptRunResult> {
    const result = await this.runScript(settings, "validate_note.py", [
      note,
      "--vault", this.options.vaultBasePath,
    ], signal, Math.min(60_000, this.remainingMs()));
    const errors = await validateDiagrams(bodyOnly(await fs.readFile(note, "utf8")), async (source) => {
      if (signal.aborted) throw new Error("CANCELLED");
      const engine = await loadMermaid();
      await engine.parse(source);
      const output = await engine.render(`readerDiagram${Date.now()}${Math.random().toString(36).slice(2)}`, source);
      if (!output.svg?.includes("<svg")) throw new Error("DIAGRAM_RENDER_FAILED");
    });
    if (errors.length) {
      const last = result.results.at(-1);
      if (last) {
        last.status = "error";
        last.code = "NOTE_VALIDATION_FAILED";
        last.errors = [...(last.errors || []), ...errors];
      }
      result.exitCode = 1;
    }
    return result;
  }

  private async runScript(
    settings: YouTubeReaderSettings,
    filename: string,
    args: string[],
    signal: AbortSignal,
    maximumMs: number,
    extraEnv: Record<string, string> = {},
  ): Promise<ScriptRunResult> {
    const result = await this.runner.run(
      settings.pythonExecutable,
      path.join(settings.skillDirectory, "scripts", filename),
      args,
      {
        cwd: settings.skillDirectory,
        signal,
        env: extraEnv,
        timeoutMs: Math.max(1_000, Math.min(maximumMs, this.remainingMs())),
        onProgress: async (progress) => {
          const stage = normalizeStage(String(progress.stage || this.state.stage));
          await this.progress(
            stage,
            String(progress.message || this.state.message),
            Math.max(STAGE_PERCENT[stage] || 0, Number(progress.percent) || 0),
          );
        },
      },
    );
    if (result.timedOut) throw new Error(timeoutErrorForScript(filename));
    return result;
  }

  private async heartbeat(): Promise<void> {
    if (this.state.status !== "running") return;
    const stageSeconds = Math.floor((Date.now() - this.stageStartedAt) / 1000);
    const waiting = modelWaitingHint(String(this.state.stage), stageSeconds, Math.round(this.stageModelLimitMs / 1000));
    await this.setState({
      elapsed_seconds: Math.floor((Date.now() - this.startedAt) / 1000),
      stage_elapsed_seconds: stageSeconds,
      ...(waiting ? { message: waiting } : {}),
    });
  }

  private stageModelLimit(baseMs: number, promptChars: number): number {
    this.stageModelLimitMs = modelTimeoutMs(baseMs, promptChars);
    return this.stageModelLimitMs;
  }

  private armHardTimeout(): void {
    if (this.hardTimeout) clearTimeout(this.hardTimeout);
    this.hardTimeout = setTimeout(() => {
      this.timedOut = true;
      this.controller?.abort();
      void this.runner.stop();
    }, Math.max(1_000, this.jobLimitMs - (Date.now() - this.startedAt)));
  }

  private async exposeDraftForReview(draftPath: string): Promise<string> {
    const normalizedVault = this.options.vaultBasePath.replace(/[\\/]+$/, "").replace(/[\\/]+/g, "/");
    const normalizedDraft = draftPath.replace(/[\\/]+/g, "/");
    if (!normalizedDraft.startsWith(`${normalizedVault}/`)) throw new Error("PATH_OUTSIDE_VAULT: 草稿路径不在当前 Vault 内。");
    if (!(await pathExists(draftPath))) throw new Error("DRAFT_MISSING: 草稿文件不存在，请改用「重新写作（复用素材）」。");
    const reviewPath = draftReviewPath(draftPath);
    const stale = !(await pathExists(reviewPath))
      || (await fs.stat(draftPath)).mtimeMs > (await fs.stat(reviewPath)).mtimeMs + 1000;
    if (stale) {
      await fs.mkdir(path.dirname(reviewPath), { recursive: true });
      await fs.copyFile(draftPath, reviewPath);
    }
    return reviewPath;
  }

  private async progress(stage: string, message: string, percent: number): Promise<void> {
    if (this.state.status !== "running") return;
    const normalizedStage = normalizeStage(stage);
    if (normalizedStage !== this.state.stage) this.stageStartedAt = Date.now();
    await this.setState({
      type: "progress",
      status: "running",
      stage: normalizedStage,
      message,
      progress_percent: Math.max(this.state.progress_percent, Math.min(99, Math.round(percent))),
      elapsed_seconds: Math.floor((Date.now() - this.startedAt) / 1000),
      stage_elapsed_seconds: Math.floor((Date.now() - this.stageStartedAt) / 1000),
    });
  }

  private async setState(patch: Partial<JobState>): Promise<void> {
    this.state = { ...this.state, ...patch };
    await this.options.persist(this.state);
  }

  private remainingMs(): number {
    return Math.max(1_000, this.jobLimitMs - (Date.now() - this.startedAt));
  }

  private remainingSeconds(): number {
    return Math.max(30, Math.floor(this.remainingMs() / 1000));
  }
}

function modelTimeoutHint(stage: string): string {
  if (stage === "planning") return "字幕已保存，规划和截图尚未生成；可点击“继续写作（复用素材）”，复用字幕重新规划。";
  if (stage === "validation" || stage === "validation_repair") return "字幕、规划和截图已保存，正文草稿已保留，可点击“继续写作（复用素材）”。";
  return "字幕、文章规划和截图已保存，可点击“继续写作（复用素材）”。";
}

function modelWaitingHint(stage: string, seconds: number, limitSeconds: number): string {
  if (stage === "planning") return `模型正在阅读字幕并规划文章与截图，已等待 ${seconds} 秒（本阶段最长 ${limitSeconds} 秒）；字幕已保存。`;
  if (stage === "writing") return `模型正在生成正文，已等待 ${seconds} 秒（本阶段最长 ${limitSeconds} 秒）；字幕、规划和截图已保存。`;
  if (stage === "validation") return `模型正在修正校验问题，已等待 ${seconds} 秒（本阶段最长 ${limitSeconds} 秒）；正文草稿已保留。`;
  return "";
}

function requireSuccess(run: ScriptRunResult): PipelineResult {
  const last = run.results.at(-1);
  if (last?.status === "error") throw new PipelineFailure(last);
  if (run.exitCode !== 0 || !last || last.status !== "ok") {
    throw new Error(`SCRIPT_FAILED: Skill 脚本退出码 ${run.exitCode}，且没有成功的 PIPELINE_RESULT。`);
  }
  return last;
}

function isRepairableValidation(run: ScriptRunResult): boolean {
  const result = run.results.at(-1);
  return result?.status === "error" && result.code === "NOTE_VALIDATION_FAILED";
}

/** Content-depth problems cannot be fixed by re-repairing the same thin body on resume. */
const REWRITE_VALIDATION_CODES = new Set([
  "DETAIL_CONTENT_SHALLOW", "DETAIL_CHAPTERS_INSUFFICIENT", "DETAIL_CHAPTER_SHALLOW",
  "OUTLINE_CHAPTER_MISSING", "REPEATED_CONTENT", "CHINESE_CONTENT_INSUFFICIENT",
]);
function needsRewrite(errors: unknown): boolean {
  return Array.isArray(errors) && errors.some((item) => REWRITE_VALIDATION_CODES.has(String((item as { code?: string })?.code || "")));
}

function composeNote(source: string, body: string, updates: Record<string, string>): string {
  const updated = updateFrontmatter(source, updates);
  const frontmatter = splitFrontmatter(updated).frontmatter;
  return `---\n${frontmatter}\n---\n${body.trim()}\n`;
}

async function assertSkillScripts(skill: string): Promise<void> {
  for (const relative of [
    "VERSION",
    "references/note-contract.md",
    "scripts/extract_transcript.py",
    "scripts/extract_frames.py",
    "scripts/validate_note.py",
      "scripts/bilibili_source.py",
  ]) {
    try {
      await fs.access(path.join(skill, ...relative.split("/")));
    } catch {
      throw new Error(`SKILL_FILE_MISSING: 找不到 ${relative}，请检查 Skill 目录。`);
    }
  }
}

function hasApiKey(app: App): boolean {
  try {
    return Boolean(app.secretStorage?.getSecret("youtube-note-reader-api-key"));
  } catch {
    return false;
  }
}

function normalizeStage(value: string): PipelineStage {
  if (value === "frame_plan") return "planning";
  if (value === "note_validation") return "validation";
  if (["credentials", "materials", "planning", "frames", "writing", "validation", "complete", "failed", "cancelled", "idle"].includes(value)) {
    return value as PipelineStage;
  }
  return "materials";
}

function isSupportedVideoUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "bilibili.com", "www.bilibili.com", "b23.tv"].includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function videoId(url: string): string {
  return videoAssetId(url);
}

function requiredString(value: unknown, code: string): string {
  if (typeof value !== "string" || !value) throw new Error(`${code}: Skill 没有返回必需文件路径。`);
  return value;
}

function errorCode(message: string): string {
  return message.match(/^([A-Z][A-Z0-9_]+):/)?.[1] || "PIPELINE_FAILED";
}

function draftReviewPath(draftPath: string): string {
  const stagingDir = path.dirname(draftPath);
  return path.join(path.dirname(stagingDir), "_review", path.basename(stagingDir), path.basename(draftPath));
}

async function pathExists(target: string): Promise<boolean> {
  try { await fs.access(target); return true; } catch { return false; }
}

async function readIfExists(target: string): Promise<string | null> {
  try {
    return await fs.readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function restoreFile(target: string, source: string | null): Promise<void> {
  if (source === null) await fs.rm(target, { force: true }).catch(() => undefined);
  else await fs.writeFile(target, source, "utf8");
}

function idleState(): JobState {
  return {
    type: "status",
    request_id: "",
    status: "idle",
    stage: "idle",
    message: "准备就绪。",
    elapsed_seconds: 0,
    progress_percent: 0,
  };
}
