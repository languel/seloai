import { buildNarratorConfig, getEffectiveVoice } from '../data/defaultData';
import { placeKey } from '../engine/placeNames';
import type { StoryLine } from '../music/listener';
import { parseScore, scorePrompt, type ScribeScore } from '../music/scribeScore';
import { shortName } from '../engine/names';
import { ttsInstruction } from './voiceAccent';
import { kokoroEngine, kokoroVoiceFor } from './kokoroEngine';
import { phononEngine } from './phononEngine';
import { phononRecipeFor, recipeVoiceKey } from './phononVoiceRecipe';
import { omniSpeaksFirst, voiceApiReady, voiceOn, voiceOrder, type VoiceEngineStep } from './voiceChoice';
import { busFor, busInput } from './mixer';
import { castPronounLine, type CastEntry } from './castPronouns';
import type {
  BrainEngineKind,
  ChatMessage,
  ModelProgress,
  ModelSettings,
  TelemetryEvent,
  TextDtype,
  VillagerConfig,
  VillagerRuntime,
} from '../engine/types';
import { bonsaiEngine } from './bonsaiEngine';
import { omniEngine } from './omniEngine';
import { minicpmEngine } from './minicpmEngine';
import { chatWithExternalApi, synthesizeSpeechViaApi } from './localApiClient';
import { isTextTooSimilar, parseDialogueAndNarration, speakableText, type ParsedDialogue } from '../engine/dialogueText';
import {
  GENERIC_WORLD_CONTEXT,
  describeSetting,
  fillTemplate,
  placeName,
  selectLines,
  type WorldContext,
} from '../world/worldContext';
import { saveLastLoadedModel, type ModelCacheSpec } from './modelCache';
import {
  StreamingPcmPlayer,
  cancelActiveWebSpeech,
  setAudioPaused,
  trackPlaybackContext,
  speakWebSpeechAsync,
  type SpatialMix,
} from './audioPipeline';

export { isTextTooSimilar, parseDialogueAndNarration, type ParsedDialogue };

/** Write and speak a reply in one Omni pass (faster, but ignores the voice instruction). */
const ONE_PASS_OMNI_VOICE = false;

function pushRing(arr: string[] | undefined, value: string, max = 6): string[] {
  const clean = value.trim();
  if (!clean) return arr ?? [];
  const next = [...(arr ?? []), clean];
  return next.slice(-max);
}

function pickFreshCandidate(candidates: string[], avoid: string[], cursorSeed = 0): string {
  if (candidates.length === 0) return '';
  const start = Math.abs(cursorSeed) % candidates.length;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[(start + i) % candidates.length]!;
    if (!isTextTooSimilar(c, avoid, 0.52)) return c;
  }
  return candidates[start]!;
}

type WorkerEvent =
  | {
      type: 'status';
      status: ModelProgress['status'];
      fraction: number;
      loadedBytes?: number;
      totalBytes?: number;
      message: string;
      error?: string;
    }
  | { type: 'generate_chunk'; requestId: string; chunk: string }
  | { type: 'generate_done'; requestId: string; text: string; durationMs: number; tokensPerSec: number }
  | { type: 'generate_error'; requestId: string; error: string };

interface PendingRequest {
  resolve: (val: { text: string; durationMs: number; tokensPerSec: number }) => void;
  reject: (err: Error) => void;
  onChunk?: (chunk: string) => void;
}

class BrainRouter {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private reqCounter = 0;
  private pendingTextLoad: { modelId: string; dtype: TextDtype } | null = null;
  private loadedTextModelId = '';
  public textProgress: ModelProgress = {
    status: 'unloaded',
    fraction: 0,
    message: 'LFM3-1.7B not loaded',
  };
  private textListeners = new Set<(p: ModelProgress) => void>();
  private telemetryListeners = new Set<(ev: TelemetryEvent) => void>();
  public telemetryLog: TelemetryEvent[] = [];
  private activePlayer: StreamingPcmPlayer | null = null;
  private activeSpatialResolver: (() => SpatialMix) | null = null;
  private speechQueue: Promise<void> = Promise.resolve();
  private speechEpoch = 0;
  /** The world's places, so a tag in a spoken line is said as the place's name. */
  private places: readonly { tag?: string; label: string }[] = [];

  setPlaces(places: readonly { tag?: string; label: string }[] | undefined) {
    this.places = places ?? [];
  }
  public activeSpeechInfo: {
    speakerId: string;
    speakerName: string;
    text: string;
    engine: 'omni' | 'phonon' | 'kokoro' | 'api-tts' | 'webspeech';
    startedAt: number;
  } | null = null;
  private speechListeners = new Set<(info: BrainRouter['activeSpeechInfo']) => void>();

  subscribeSpeechState(fn: (info: BrainRouter['activeSpeechInfo']) => void): () => void {
    this.speechListeners.add(fn);
    fn(this.activeSpeechInfo);
    return () => this.speechListeners.delete(fn);
  }

  private setActiveSpeech(info: BrainRouter['activeSpeechInfo']) {
    this.activeSpeechInfo = info;
    for (const fn of this.speechListeners) fn(info);
  }
  private random: () => number = Math.random;
  private clockNow: () => number = Date.now;
  private delay: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Replaces the sources of randomness, time and pacing used by the built-in story engine,
   * and clears its anti-repetition state, so that a headless run is reproducible.
   */
  configureStoryRuntime(opts: {
    random?: () => number;
    now?: () => number;
    delay?: (ms: number) => Promise<void>;
  }) {
    if (opts.random) this.random = opts.random;
    if (opts.now) this.clockNow = opts.now;
    if (opts.delay) this.delay = opts.delay;
    resetStoryEngineState();
  }

  /** In auto mode, skip an unreachable external API until this wall-clock time. */
  private externalApiRetryAt = 0;

  public lastMetrics = {
    avgTokensPerSec: 0,
    lastTextLatencyMs: 0,
    lastOmniLatencyMs: 0,
    totalCalls: 0,
    failedCalls: 0,
  };

  getLoadedTextModelId(): string {
    return this.loadedTextModelId;
  }

  getDebugCounts(): {
    telemetryEvents: number;
    pendingWorkerRequests: number;
  } {
    return {
      telemetryEvents: this.telemetryLog.length,
      pendingWorkerRequests: this.pending.size,
    };
  }

  clearTelemetryLog() {
    this.telemetryLog = [];
  }

  subscribeTextStatus(fn: (p: ModelProgress) => void): () => void {
    this.textListeners.add(fn);
    fn(this.textProgress);
    return () => this.textListeners.delete(fn);
  }

  subscribeTelemetry(fn: (ev: TelemetryEvent) => void): () => void {
    this.telemetryListeners.add(fn);
    return () => this.telemetryListeners.delete(fn);
  }

  log(ev: Omit<TelemetryEvent, 'id' | 'timestamp'>) {
    const full: TelemetryEvent = {
      id: `tel-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      ...ev,
    };
    this.telemetryLog = [full, ...this.telemetryLog].slice(0, 200);
    for (const fn of this.telemetryListeners) fn(full);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    this.worker = new Worker(new URL('../workers/lfm3TextWorker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (e: MessageEvent<WorkerEvent>) => {
      const msg = e.data;
      if (msg.type === 'status') {
        this.textProgress = {
          status: msg.status,
          fraction: msg.fraction,
          loadedBytes: msg.loadedBytes,
          totalBytes: msg.totalBytes,
          message: msg.message,
          error: msg.error,
        };
        for (const fn of this.textListeners) fn(this.textProgress);
        if (msg.status === 'ready') {
          if (this.pendingTextLoad) {
            this.loadedTextModelId = this.pendingTextLoad.modelId;
            saveLastLoadedModel({
              brainEngine: 'transformers-onnx',
              modelId: this.pendingTextLoad.modelId,
              textDtype: this.pendingTextLoad.dtype,
            });
          }
          this.log({
            channel: 'lfm3-1.7b',
            level: 'success',
            title: 'LFM3-1.7B Ready',
            detail: msg.message,
          });
        } else if (msg.status === 'unloaded') {
          this.loadedTextModelId = '';
        } else if (msg.status === 'error') {
          this.loadedTextModelId = '';
          this.log({
            channel: 'lfm3-1.7b',
            level: 'error',
            title: 'LFM3-1.7B Load Error',
            detail: msg.error || msg.message,
          });
        }
      } else if (msg.type === 'generate_chunk') {
        this.pending.get(msg.requestId)?.onChunk?.(msg.chunk);
      } else if (msg.type === 'generate_done') {
        const req = this.pending.get(msg.requestId);
        if (req) {
          this.pending.delete(msg.requestId);
          req.resolve({
            text: msg.text,
            durationMs: msg.durationMs,
            tokensPerSec: msg.tokensPerSec,
          });
        }
      } else if (msg.type === 'generate_error') {
        const req = this.pending.get(msg.requestId);
        if (req) {
          this.pending.delete(msg.requestId);
          req.reject(new Error(msg.error));
        }
      }
    };
    this.worker.onerror = (ev) => {
      const err = new Error(ev.message || 'Text worker encountered a fatal error');
      this.rejectAllPending(err);
    };
    return this.worker;
  }

  private rejectAllPending(err: Error) {
    if (this.pending.size === 0) return;
    for (const req of this.pending.values()) {
      req.reject(err);
    }
    this.pending.clear();
  }

  loadTextModel(modelId: string, dtype: TextDtype) {
    this.pendingTextLoad = { modelId, dtype };
    this.log({
      channel: 'lfm3-1.7b',
      level: 'info',
      title: 'Loading ONNX Brain',
      detail: `Model: ${modelId} (${dtype})`,
    });
    const w = this.ensureWorker();
    w.postMessage({ type: 'load', modelId, dtype });
  }

  /**
   * Unload inactive heavyweight WebGPU / ONNX engines so multiple multi-GB models
   * are never held resident in VRAM/RAM at the same time by accident.
   */
  async unloadInactiveEngines(
    keepEngine: BrainEngineKind | 'none',
    opts?: { preserveOmni?: boolean },
  ): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (keepEngine !== 'lfm3-omni' && !opts?.preserveOmni && omniEngine.isReady()) {
      tasks.push(omniEngine.unload());
    }
    if (keepEngine !== 'minicpm5-gguf' && minicpmEngine.isReady()) {
      tasks.push(minicpmEngine.unload());
    }
    if (keepEngine !== 'bonsai2-gguf' && bonsaiEngine.isReady()) {
      tasks.push(bonsaiEngine.unload());
    }
    if (keepEngine !== 'transformers-onnx' && this.isTextModelReady()) {
      this.unloadTextModel();
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
      this.log({
        channel: 'lfm3-1.7b',
        level: 'info',
        title: 'Reclaimed Inactive Model Memory',
        detail: `Unloaded unused engine(s) before activating ${keepEngine}.`,
      });
    }
  }

  async unloadAllModels(): Promise<void> {
    this.flushAudioQueue();
    await this.unloadInactiveEngines('none', { preserveOmni: false });
    this.terminateTextWorker();
  }

  /**
   * Unified loader for any WebGPU brain preset (LFM3-Omni, MiniCPM5 GGUF, Bonsai-2 GGUF, or Transformers ONNX).
   */
  async loadConfiguredBrain(
    spec: ModelCacheSpec,
    opts?: { preserveOmni?: boolean },
  ): Promise<void> {
    await this.unloadInactiveEngines(spec.brainEngine, {
      preserveOmni: opts?.preserveOmni,
    });

    if (spec.brainEngine === 'lfm3-omni') {
      const modelId = spec.modelId.trim() || 'LiquidAI/LFM3-Omni-2B-GGUF';
      const mmproj = spec.omniMmproj?.trim() || undefined;
      try {
        await omniEngine.load(modelId, mmproj);
        this.flushAudioQueue();
        this.log({
          channel: 'lfm3-omni',
          level: 'success',
          title: 'LFM3-Omni-2B Ready',
          detail: `${modelId} loaded on ${omniEngine.deviceLabel}`,
        });
      } catch (err: any) {
        this.log({
          channel: 'lfm3-omni',
          level: 'error',
          title: 'LFM3-Omni-2B Load Error',
          detail: err?.message || String(err),
        });
        throw err;
      }
      return;
    }

    if (spec.brainEngine === 'minicpm5-gguf') {
      const modelId = spec.modelId.trim() || 'openbmb/MiniCPM5-2B-GGUF';
      try {
        await minicpmEngine.load(modelId);
        this.log({
          channel: 'lfm3-1.7b',
          level: 'success',
          title: 'MiniCPM5-2B Ready',
          detail: `${modelId} loaded on WebGPU`,
        });
      } catch (err: any) {
        this.log({
          channel: 'lfm3-1.7b',
          level: 'error',
          title: 'MiniCPM5-2B Load Error',
          detail: err?.message || String(err),
        });
        throw err;
      }
      return;
    }

    if (spec.brainEngine === 'bonsai2-gguf') {
      const modelId = spec.modelId.trim() || 'prism-ml/Ternary-Bonsai-2-27B-gguf';
      try {
        await bonsaiEngine.load(modelId);
        this.log({
          channel: 'lfm3-1.7b',
          level: 'success',
          title: 'Ternary Bonsai-2 27B Ready',
          detail: `${modelId} loaded on WebGPU`,
        });
      } catch (err: any) {
        this.log({
          channel: 'lfm3-1.7b',
          level: 'error',
          title: 'Bonsai-2 27B Load Error',
          detail: err?.message || String(err),
        });
        throw err;
      }
      return;
    }

    this.loadTextModel(spec.modelId.trim(), spec.textDtype ?? 'q4f16');
  }

  unloadTextModel() {
    this.rejectAllPending(new Error('Text model unloaded.'));
    this.loadedTextModelId = '';
    this.worker?.postMessage({ type: 'unload' });
  }

  terminateTextWorker() {
    this.rejectAllPending(new Error('Text worker terminated.'));
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.loadedTextModelId = '';
    this.textProgress = {
      status: 'unloaded',
      fraction: 0,
      message: 'LFM3-1.7B not loaded',
    };
    for (const fn of this.textListeners) fn(this.textProgress);
  }

  isTextModelReady(): boolean {
    return this.textProgress.status === 'ready';
  }

  async generateText(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    opts?: { maxNewTokens?: number; temperature?: number; onChunk?: (c: string) => void },
  ): Promise<{ text: string; durationMs: number; tokensPerSec: number }> {
    if (!this.isTextModelReady()) {
      throw new Error('LFM3-1.7B is not loaded.');
    }
    const w = this.ensureWorker();
    const requestId = `req-${++this.reqCounter}`;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject, onChunk: opts?.onChunk });
      w.postMessage({
        type: 'generate',
        requestId,
        messages,
        maxNewTokens: opts?.maxNewTokens ?? 140,
        temperature: opts?.temperature ?? 0.45,
      });
    });
  }

  async generateVillagerReply(params: {
    villager: VillagerConfig;
    runtime: VillagerRuntime;
    partnerName: string;
    history: ChatMessage[];
    /** Setting-specific knowledge; a neutral default is used when omitted. */
    world?: WorldContext;
    /** Everyone in the world with their pronouns, from the character sheets. */
    cast?: CastEntry[];
    /**
     * `greetings` before the Scribe has set the story: only hellos and small talk, no plot.
     * `story` (the default) once it is under way.
     */
    phase?: 'greetings' | 'story';
    settings: ModelSettings;
    onChunk?: (chunk: string) => void;
    onBeforeSpeak?: (info: {
      text: string;
      source: ChatMessage['source'];
      durationMs: number;
    }) => void | Promise<void>;
    speakSpatialResolver?: () => SpatialMix;
  }): Promise<{
    text: string;
    source: ChatMessage['source'];
    durationMs: number;
    audioHandled?: boolean;
  }> {
    const { villager, runtime, partnerName, history, settings } = params;
    const world = params.world ?? GENERIC_WORLD_CONTEXT;
    const greetings = params.phase === 'greetings';
    const memories = runtime.memories
      .slice(-4)
      .map((m) => `- ${m.summary}`)
      .join('\n');
    const worldEvents = (runtime.worldFeed ?? [])
      .slice(-4)
      .map((ev) => `- ${ev}`)
      .join('\n');

    const spokenHistory = history.filter((m) => m.kind !== 'narration');
    const latestNarration = [...history].reverse().find((m) => m.kind === 'narration')?.text;
    const recentSelfLines = [
      ...spokenHistory.filter((m) => m.senderId === villager.id).map((m) => m.text),
      ...(runtime.recentUtterances ?? []),
    ].slice(-6);
    // Lines a reply must not echo: its own recent lines, and what the others just said (a small
    // model will happily say the line it was answering, word for word).
    const othersRecent = spokenHistory.filter((m) => m.senderId !== villager.id).slice(-3).map((m) => m.text);
    const avoidLines = [...recentSelfLines, ...othersRecent];
    const turnIdx = spokenHistory.length;
    const sceneTactic =
      turnIdx === 0
        ? `Jump straight into the moment: react to what just happened nearby, tease a suspicion, or ask ${partnerName} something unexpected.`
        : turnIdx === 1
          ? `Counter, question, or complicate what ${partnerName} just said—reveal a subtle detail, doubt, wager, or local rumor.`
          : `Steer the moment toward a decision: make a pact, warn ${partnerName}, change the subject sharply, or commit to what you'll do next.`;

    const systemPrompt = greetings
      ? [
          `You are ${villager.name} in the ${describeSetting(world)}, on an ordinary moment before anything has happened.`,
          `Who you are (keep implicit—NEVER recite your job title or copy this bio): ${villager.identity}`,
          castPronounLine(params.cast),
          `The story has not begun yet. Only greet ${partnerName} and make small talk: the weather, the day's work, family, a kind word. Do NOT raise any trouble, curse, demand, sacrifice, secret, plan or quest.`,
          `Answer what ${partnerName} said in your own words; never repeat or echo their line.`,
          addressLine(partnerName),
          `Reply in one short, warm spoken sentence (under 20 words), in first person, plain dialogue only. Always write strictly in natural English. NEVER start with or utter your own name (never write "${villager.name}:").`,
        ]
          .filter(Boolean)
          .join('\n')
      : [
      `You are ${villager.name} in the living ${describeSetting(world)}.`,
      world.premise ? `Situation: ${world.premise}` : '',
      `Background subtext (keep implicit—NEVER recite your job title or copy this bio): ${villager.identity}`,
      `Current drive: ${runtime.currentIntention || villager.plan}`,
      castPronounLine(params.cast),
      memories ? `Personal memories:\n${memories}` : '',
      worldEvents ? `Recent world events & rumors:\n${worldEvents}` : '',
      recentSelfLines.length
        ? `Already said recently (NEVER repeat, rephrase, or harp on these lines/objects again):\n${recentSelfLines.slice(-3).map((l) => `- ${l}`).join('\n')}`
        : '',
      latestNarration ? `Just unfolded right here: ${latestNarration}` : '',
      `Dramatic direction: ${sceneTactic}`,
      `Answer what ${partnerName} just said in your own words; never repeat or echo their line.`,
      addressLine(partnerName),
      `Respond to ${partnerName} in 1 to 2 crisp, vivid spoken sentences (under 45 words). Vary rhythm and tone—be playful, guarded, superstitious, blunt, or curious as the moment demands.`,
      `Speak ONLY plain dialogue in first person. Always write strictly in natural English regardless of voice accent. NEVER start with or utter your own name (never write "${villager.name}:"), never re-introduce your profession, and avoid stage directions.`,
    ]
      .filter(Boolean)
      .join('\n');

    const chatMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: systemPrompt },
      ...history.slice(-6).map((m) => {
        if (m.senderId === villager.id) {
          return { role: 'assistant' as const, content: m.text };
        }
        if (m.kind === 'narration' || m.senderId === 'narrator') {
          return { role: 'user' as const, content: `[Dungeon Master Scene]: ${m.text}` };
        }
        return { role: 'user' as const, content: `${m.senderName}: "${m.text}"` };
      }),
    ];

    if (chatMessages.length === 1) {
      chatMessages.push({
        role: 'user',
        content: `Spark an interesting exchange with ${partnerName} right here—react to the atmosphere, a rumor, or something unresolved between you.`,
      });
    }

    // 1. LFM3-Omni-2B as All-in-One Village Brain (first-choice when selected or when it's the only WebGPU model loaded)
    const preferOmniBrain =
      settings.inferenceMode === 'lfm3-omni-brain' ||
      ((settings.inferenceMode === 'auto' || settings.inferenceMode === 'strict-webgpu') &&
        settings.brainEngine === 'lfm3-omni') ||
      (settings.inferenceMode === 'auto' &&
        !this.isTextModelReady() &&
        !minicpmEngine.isReady() &&
        !bonsaiEngine.isReady() &&
        omniEngine.isReady());

    if (preferOmniBrain) {
      if (omniEngine.isReady()) {
        const voice = getEffectiveVoice(villager, settings.worldLanguage);
        const mix = params.speakSpatialResolver?.();
        // Speaking in the same pass buries the voice instruction under the whole persona prompt,
        // so accents were lost. The reply is written here and voiced afterwards by speakLine,
        // which gives the voice only the instruction template, exactly as Test Voice does.
        const wantVoice = Boolean(
          ONE_PASS_OMNI_VOICE && params.speakSpatialResolver && omniSpeaksFirst(settings) && mix?.inRange,
        );

        // The voice gets the user's instruction template and nothing else about how to speak.
        const voiceInstruction = ttsInstruction(voice.language, settings.worldLanguage, voice.gender, settings.ttsInstructionTemplate);
        const omniMessages = wantVoice
          ? [
              {
                role: 'system' as const,
                content: `Respond with interleaved text and audio. ${voiceInstruction}\n${systemPrompt}`,
              },
              ...chatMessages.slice(1),
            ]
          : chatMessages;

        const runOmniBrainTurn = async () => {
          const genEpoch = this.speechEpoch;
          const bufferedPcm: Float32Array[] = [];

          try {
            const res = await omniEngine.generateChatReply({
              messages: omniMessages,
              voice: wantVoice,
              maxNewTokens: wantVoice ? 260 : 120,
              onTextChunk: params.onChunk,
              onAudioChunk: wantVoice ? (pcm) => bufferedPcm.push(pcm) : undefined,
            });
            const rawCleanText = parseDialogueAndNarration(res.text, villager.name).display;
            const repeated = isTextTooSimilar(rawCleanText, avoidLines, 0.58);
            const cleanText = repeated
              ? synthesizeStorySimReply(villager, partnerName, history, avoidLines, world, greetings)
              : rawCleanText;

            this.lastMetrics.lastOmniLatencyMs = res.durationMs;
            this.lastMetrics.lastTextLatencyMs = res.durationMs;
            this.lastMetrics.avgTokensPerSec = res.tokensPerSec;
            this.lastMetrics.totalCalls += 1;
            this.log({
              channel: 'lfm3-omni',
              level: 'success',
              title: `${villager.name} → ${partnerName} (Omni Brain${wantVoice ? '+Voice' : ''})`,
              detail: cleanText,
              durationMs: res.durationMs,
              tokensPerSec: res.tokensPerSec,
            });

            // Commit/render final text into the conversation log BEFORE starting voice playback.
            await params.onBeforeSpeak?.({
              text: cleanText,
              source: 'lfm3-omni',
              durationMs: res.durationMs,
            });

            const canPlayBuffered = Boolean(
              wantVoice &&
                !repeated &&
                bufferedPcm.length > 0 &&
                params.speakSpatialResolver &&
                genEpoch === this.speechEpoch,
            );
            let playedBuffered = false;

            if (canPlayBuffered) {
              await this.enqueueSpeechTurn(async () => {
                if (genEpoch !== this.speechEpoch) return;
                const currentMix = params.speakSpatialResolver?.();
                if (!currentMix?.inRange) return;
                this.activeSpatialResolver = params.speakSpatialResolver ?? null;
                this.setActiveSpeech({
                  speakerId: villager.id,
                  speakerName: villager.name,
                  text: cleanText,
                  engine: 'omni',
                  startedAt: Date.now(),
                });
                const player = new StreamingPcmPlayer(
                  omniEngine.audioSampleRate,
                  () => {
                    if (this.activePlayer === player) {
                      this.activePlayer = null;
                      this.activeSpatialResolver = null;
                      this.setActiveSpeech(null);
                    }
                  },
                  currentMix,
                  voice,
                  undefined,
                  busFor(villager),
                );
                this.activePlayer = player;
                try {
                  for (const pcm of bufferedPcm) {
                    player.push(pcm);
                  }
                  bufferedPcm.length = 0;
                  player.end();
                  playedBuffered = true;
                  await player.waitForEnd();
                } catch (playErr) {
                  bufferedPcm.length = 0;
                  player.stop();
                  if (this.activePlayer === player) {
                    this.activePlayer = null;
                    this.activeSpatialResolver = null;
                  }
                  this.setActiveSpeech(null);
                  throw playErr;
                }
              });
            }
            bufferedPcm.length = 0;

            return {
              text: cleanText,
              source: 'lfm3-omni' as const,
              durationMs: res.durationMs,
              audioHandled: playedBuffered,
            };
          } catch (err: any) {
            bufferedPcm.length = 0;
            this.lastMetrics.failedCalls += 1;
            this.activeSpatialResolver = null;
            this.log({
              channel: 'lfm3-omni',
              level: 'warn',
              title: 'Omni Brain fallback',
              detail: err?.message || String(err),
            });
            if (
              settings.inferenceMode === 'lfm3-omni-brain' ||
              settings.inferenceMode === 'strict-webgpu'
            ) {
              throw err;
            }
            return null;
          }
        };

        const omniResult = await runOmniBrainTurn();
        if (omniResult) {
          runtime.recentUtterances = pushRing(runtime.recentUtterances, omniResult.text);
          return omniResult;
        }
      } else if (
        settings.inferenceMode === 'lfm3-omni-brain' ||
        (settings.inferenceMode === 'strict-webgpu' && settings.brainEngine === 'lfm3-omni')
      ) {
        throw new Error('LFM3-Omni Brain mode selected, but LFM3-Omni-2B is not loaded yet.');
      }
    }

    // Shared fallback chain across WebGPU GGUF/ONNX and local Ollama/LM Studio
    let routed = await this.runTextBrain(chatMessages, settings, {
      maxTokens: 125,
      temperature: 0.78,
      onChunk: params.onChunk,
      logLabel: `${villager.name} → ${partnerName}`,
      sanitizeName: villager.name,
      allowOmniFallback: false,
    });
    if (routed) {
      if (isTextTooSimilar(routed.text, avoidLines, 0.58)) {
        const retryMessages = [
          ...chatMessages,
          {
            role: 'user' as const,
            content: `STOP. "${routed.text}" repeats what was already said. Answer ${partnerName} in your own words instead: a new observation, question, or next step, under 35 words. Never echo their line.`,
          },
        ];
        const retry = await this.runTextBrain(retryMessages, settings, {
          maxTokens: 125,
          temperature: 0.92,
          logLabel: `${villager.name} → ${partnerName} (Pivot)`,
          sanitizeName: villager.name,
          allowOmniFallback: false,
        }).catch(() => null);
        if (retry && !isTextTooSimilar(retry.text, avoidLines, 0.58)) {
          routed = retry;
        } else {
          const fresh = synthesizeStorySimReply(villager, partnerName, history, avoidLines, world, greetings);
          runtime.recentUtterances = pushRing(runtime.recentUtterances, fresh);
          return { ...routed, text: fresh };
        }
      }
      runtime.recentUtterances = pushRing(runtime.recentUtterances, routed.text);
      return routed;
    }

    // Story-Sim deterministic persona fallback (instant, zero VRAM)
    const started = performance.now();
    await this.delay(180);
    const reply = synthesizeStorySimReply(villager, partnerName, history, avoidLines, world, greetings);
    runtime.recentUtterances = pushRing(runtime.recentUtterances, reply);
    const durationMs = Math.round(performance.now() - started);
    this.log({
      channel: 'sim',
      level: 'info',
      title: `${villager.name} → ${partnerName} (Story Sim)`,
      detail: reply,
      durationMs,
    });
    return { text: reply, source: 'story-sim', durationMs };
  }

  private async runTextBrain(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    settings: ModelSettings,
    opts: {
      maxTokens: number;
      temperature: number;
      onChunk?: (chunk: string) => void;
      logLabel?: string;
      sanitizeName?: string;
      allowOmniFallback?: boolean;
    },
  ): Promise<{ text: string; source: ChatMessage['source']; durationMs: number } | null> {
    if (settings.inferenceMode === 'story-sim') return null;

    if (
      opts.allowOmniFallback !== false &&
      (settings.inferenceMode === 'lfm3-omni-brain' ||
        settings.brainEngine === 'lfm3-omni' ||
        (!this.isTextModelReady() && !minicpmEngine.isReady() && !bonsaiEngine.isReady())) &&
      omniEngine.isReady()
    ) {
      try {
        const res = await omniEngine.generateChatReply({
          messages,
          voice: false,
          maxNewTokens: opts.maxTokens,
          onTextChunk: opts.onChunk,
        });
        const cleanText = parseDialogueAndNarration(res.text, opts.sanitizeName).display;
        this.lastMetrics.lastOmniLatencyMs = res.durationMs;
        this.lastMetrics.lastTextLatencyMs = res.durationMs;
        this.lastMetrics.avgTokensPerSec = res.tokensPerSec;
        this.lastMetrics.totalCalls += 1;
        if (opts.logLabel) {
          this.log({
            channel: 'lfm3-omni',
            level: 'success',
            title: `${opts.logLabel} (Omni Brain)`,
            detail: cleanText,
            durationMs: res.durationMs,
            tokensPerSec: res.tokensPerSec,
          });
        }
        return { text: cleanText, source: 'lfm3-omni', durationMs: res.durationMs };
      } catch (err: any) {
        if (settings.inferenceMode === 'lfm3-omni-brain' || settings.inferenceMode === 'strict-webgpu') {
          throw err;
        }
      }
    }

    if (
      (settings.inferenceMode === 'auto' || settings.inferenceMode === 'strict-webgpu') &&
      settings.brainEngine === 'minicpm5-gguf' &&
      minicpmEngine.isReady()
    ) {
      try {
        const res = await minicpmEngine.generateText(messages, {
          maxNewTokens: opts.maxTokens,
          onChunk: opts.onChunk,
        });
        const cleanText = parseDialogueAndNarration(res.text, opts.sanitizeName).display;
        this.lastMetrics.avgTokensPerSec = res.tokensPerSec;
        this.lastMetrics.lastTextLatencyMs = res.durationMs;
        this.lastMetrics.totalCalls += 1;
        if (opts.logLabel) {
          this.log({
            channel: 'lfm3-1.7b',
            level: 'success',
            title: `${opts.logLabel} (MiniCPM5-2B)`,
            detail: cleanText,
            durationMs: res.durationMs,
            tokensPerSec: res.tokensPerSec,
          });
        }
        return { text: cleanText, source: 'minicpm5', durationMs: res.durationMs };
      } catch (err: any) {
        if (settings.inferenceMode === 'strict-webgpu') throw err;
      }
    }

    if (
      (settings.inferenceMode === 'auto' || settings.inferenceMode === 'strict-webgpu') &&
      settings.brainEngine === 'bonsai2-gguf' &&
      bonsaiEngine.isReady()
    ) {
      try {
        const res = await bonsaiEngine.generateText(messages, {
          maxNewTokens: opts.maxTokens,
          onChunk: opts.onChunk,
        });
        const cleanText = parseDialogueAndNarration(res.text, opts.sanitizeName).display;
        this.lastMetrics.avgTokensPerSec = res.tokensPerSec;
        this.lastMetrics.lastTextLatencyMs = res.durationMs;
        this.lastMetrics.totalCalls += 1;
        if (opts.logLabel) {
          this.log({
            channel: 'lfm3-1.7b',
            level: 'success',
            title: `${opts.logLabel} (Bonsai-2 27B)`,
            detail: cleanText,
            durationMs: res.durationMs,
            tokensPerSec: res.tokensPerSec,
          });
        }
        return { text: cleanText, source: 'bonsai2', durationMs: res.durationMs };
      } catch (err: any) {
        if (settings.inferenceMode === 'strict-webgpu') throw err;
      }
    }

    if (
      (settings.inferenceMode === 'auto' || settings.inferenceMode === 'strict-webgpu') &&
      this.isTextModelReady()
    ) {
      try {
        const res = await this.generateText(messages, {
          maxNewTokens: opts.maxTokens,
          temperature: opts.temperature,
          onChunk: opts.onChunk,
        });
        const cleanText = parseDialogueAndNarration(res.text, opts.sanitizeName).display;
        const source: ChatMessage['source'] = settings.textModelId.toLowerCase().includes('lfm3')
          ? 'lfm3-1.7b'
          : 'webgpu-onnx';
        this.lastMetrics.avgTokensPerSec = res.tokensPerSec;
        this.lastMetrics.lastTextLatencyMs = res.durationMs;
        this.lastMetrics.totalCalls += 1;
        if (opts.logLabel) {
          this.log({
            channel: 'lfm3-1.7b',
            level: 'success',
            title: opts.logLabel,
            detail: cleanText,
            durationMs: res.durationMs,
            tokensPerSec: res.tokensPerSec,
          });
        }
        return { text: cleanText, source, durationMs: res.durationMs };
      } catch (err: any) {
        this.log({
          channel: 'lfm3-1.7b',
          level: 'warn',
          title: 'ONNX WebGPU fallback',
          detail: err?.message || String(err),
        });
        if (settings.inferenceMode === 'strict-webgpu') throw err;
      }
    }

    if (settings.inferenceMode === 'strict-webgpu') {
      throw new Error('Strict WebGPU mode enabled, but no WebGPU brain model is loaded yet.');
    }

    const useLocalApi = this.canUseExternalApi(settings);

    if (useLocalApi && settings.localApiModel.trim()) {
      const provider = settings.localApiProvider ?? 'ollama';
      try {
        const res = await chatWithExternalApi({
          provider,
          baseUrl: settings.localApiUrl,
          model: settings.localApiModel.trim(),
          apiKey: settings.localApiKey,
          messages,
          maxTokens: opts.maxTokens,
          temperature: opts.temperature,
          onChunk: opts.onChunk,
        });
        const cleanText = parseDialogueAndNarration(res.text, opts.sanitizeName).display;
        const sourceMap: Record<string, ChatMessage['source']> = {
          ollama: 'ollama',
          lmstudio: 'lmstudio',
          openai: 'openai',
          anthropic: 'anthropic',
          gemini: 'gemini',
          github: 'github',
          openrouter: 'openrouter',
          custom: 'custom-api',
        };
        const src: ChatMessage['source'] = sourceMap[provider] ?? 'custom-api';
        this.lastMetrics.lastTextLatencyMs = res.durationMs;
        this.lastMetrics.totalCalls += 1;
        this.externalApiRetryAt = 0;
        if (opts.logLabel) {
          this.log({
            channel: 'local-api',
            level: 'success',
            title: `${opts.logLabel} (${src})`,
            detail: cleanText,
            durationMs: res.durationMs,
          });
        }
        return { text: cleanText, source: src, durationMs: res.durationMs };
      } catch (err: any) {
        this.log({
          channel: 'local-api',
          level: 'warn',
          title: `${provider.toUpperCase()} API unavailable`,
          detail: err?.message || String(err),
        });
        if (settings.inferenceMode === 'local-api') throw err;
        // Fall back to the local story engine and stop retrying a dead endpoint on every call.
        this.externalApiRetryAt = Date.now() + 30_000;
      }
    }

    return null;
  }

  /**
   * Direct response when the user addresses @Scribe / @Narrator.
   */
  async generateNarratorReply(params: {
    prompt: string;
    sceneContext: string;
    history: ChatMessage[];
    /** Setting-specific knowledge; a neutral default is used when omitted. */
    world?: WorldContext;
    /** Everyone in the world with their pronouns, from the character sheets. */
    cast?: CastEntry[];
    settings: ModelSettings;
    onChunk?: (chunk: string) => void;
  }): Promise<{ text: string; source: ChatMessage['source']; durationMs: number }> {
    const narratorName = params.settings.narratorName.trim() || 'Scribe';
    const toneHint =
      params.settings.narratorStyle === 'dungeon-master'
        ? 'inventive, suspenseful Dungeon Master crafting sensory atmosphere, subtle omens, hidden stakes, and dramatic character sparks'
        : params.settings.narratorStyle === 'chronicler'
          ? 'sharp folklore chronicler noting telling gestures, quiet rivalries, and shifting village omens'
          : 'evocative fireside storyteller revealing unseen details, mood shifts, and folklore undercurrents';

    const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      {
        role: 'system',
        content: [
          `You are ${narratorName}, the unseen storyteller weaving the nearby narrative text and local situation of ${placeName(params.world ?? GENERIC_WORLD_CONTEXT)} into a living story.`,
          `Write 1 to 3 evocative third-person sentences (under 65 words) in the voice of a ${toneHint}.`,
          `Default focus: stay grounded in the focal location, nearby characters, and the recent nearby narrative flow—unless the user explicitly instructs you to zoom out, look elsewhere, or shift scenes.`,
          `Rules: NEVER output <think> tags or meta-commentary. NEVER parrot job titles, dump coordinates, or use filler like "they step close to speak". Weave sensory atmosphere, unspoken tension, or story momentum directly from what is unfolding nearby.`,
          `Never prefix your own name like "${narratorName}:" or break character. Always write strictly in English.`,
          castPronounLine(params.cast),
          params.sceneContext ? `Nearby context & narrative flow:\n${params.sceneContext}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      },
      ...params.history.slice(-4).map((m) => ({
        role: (m.senderId === 'narrator' ? 'assistant' : 'user') as 'assistant' | 'user',
        content: m.senderId === 'narrator' ? m.text : `${m.senderName}: ${m.text}`,
      })),
      { role: 'user', content: params.prompt },
    ];

    try {
      const routed = await this.runTextBrain(msgs, params.settings, {
        maxTokens: 125,
        temperature: 0.78,
        onChunk: params.onChunk,
        logLabel: `DM (${narratorName})`,
        sanitizeName: narratorName,
        allowOmniFallback: true,
      });
      if (routed) return routed;
    } catch (err) {
      if (params.settings.inferenceMode === 'strict-webgpu' || params.settings.inferenceMode === 'local-api') {
        throw err;
      }
    }

    const started = performance.now();
    await this.delay(90);
    const reply = synthesizeStorySimNarration(params.prompt, params.sceneContext, params.settings);
    const durationMs = Math.round(performance.now() - started);
    this.log({
      channel: 'sim',
      level: 'info',
      title: `DM (${narratorName} · Story Sim)`,
      detail: reply,
      durationMs,
    });
    return { text: reply, source: 'story-sim', durationMs };
  }

  /**
   * The Scribe's ear for music: one short line naming the mood and intensity of the moment,
   * for the village band (`src/music/scribeScore.ts`). Only uses a model that is already
   * loaded or a configured API; null when none answers or the answer names no mood.
   */
  async scoreMusic(params: { lines: StoryLine[]; world?: WorldContext; settings: ModelSettings }): Promise<ScribeScore | null> {
    if (params.settings.inferenceMode === 'story-sim') return null;
    const narratorName = params.settings.narratorName.trim() || 'Scribe';
    const world = params.world ?? GENERIC_WORLD_CONTEXT;
    try {
      const routed = await this.runTextBrain(
        scorePrompt({ lines: params.lines, narratorName, placeName: placeName(world), premise: params.world?.premise }),
        params.settings,
        { maxTokens: 24, temperature: 0.3, logLabel: `Music (${narratorName}'s ear)`, allowOmniFallback: true },
      );
      return routed ? parseScore(routed.text) : null;
    } catch {
      return null;
    }
  }

  /**
   * Creative Dungeon Master scene framing for autonomous encounters (opening catalyst & closing consequence).
   */
  /** True when text generation may be routed to the configured external API. */
  private canUseExternalApi(settings: ModelSettings): boolean {
    if (settings.inferenceMode === 'local-api') return true;
    return (
      settings.inferenceMode === 'auto' &&
      settings.localApiEnabled &&
      Boolean(settings.localApiUrl.trim()) &&
      Date.now() >= this.externalApiRetryAt
    );
  }

  async generateSceneBeat(params: {
    phase: 'opening' | 'closing';
    villagerA: VillagerConfig;
    runtimeA: VillagerRuntime;
    villagerB: VillagerConfig;
    runtimeB: VillagerRuntime;
    landmarkName: string;
    history?: ChatMessage[];
    /** Setting-specific knowledge; a neutral default is used when omitted. */
    world?: WorldContext;
    /** Everyone in the world with their pronouns, from the character sheets. */
    cast?: CastEntry[];
    settings: ModelSettings;
  }): Promise<string> {
    const narratorName = params.settings.narratorName.trim() || 'Scribe';
    const hasActiveWebGpu =
      omniEngine.isReady() ||
      minicpmEngine.isReady() ||
      bonsaiEngine.isReady() ||
      this.isTextModelReady();

    if (
      params.settings.inferenceMode !== 'story-sim' &&
      (hasActiveWebGpu || this.canUseExternalApi(params.settings))
    ) {
      const snippet = (params.history ?? [])
        .filter((m) => m.kind !== 'narration')
        .slice(-2)
        .map((m) => `${m.senderName}: "${m.text}"`)
        .join(' ');
      const recentAvoidNote = recentDmBeats.length
        ? `Recent scene hooks already used (DO NOT repeat these props or motifs): ${recentDmBeats.slice(-4).join(' | ')}`
        : '';

      const contextNotes = [
        `Setting: near ${params.landmarkName} in ${placeName(params.world ?? GENERIC_WORLD_CONTEXT)}`,
        params.world?.premise ? `Situation: ${params.world.premise}` : '',
        `${params.villagerA.name}'s current drive: ${params.runtimeA.currentIntention || params.villagerA.plan}`,
        `${params.villagerB.name}'s current drive: ${params.runtimeB.currentIntention || params.villagerB.plan}`,
        recentAvoidNote,
        snippet ? `What just passed between them: ${snippet}` : '',
        castPronounLine(params.cast),
      ]
        .filter(Boolean)
        .join('\n');

      const taskInstruction =
        params.phase === 'opening'
          ? `Set a compelling 1-to-2 sentence Dungeon Master opening beat as ${params.villagerA.name} and ${params.villagerB.name} encounter one another. Give them a fresh sensory detail, changing weather, overheard remark, or unresolved tension—NEVER recycle previous props like a brass key if already used.`
          : `Deliver a 1-sentence Dungeon Master consequence or lingering cliffhanger after that exchange—hinting at what changed or stirs next.`;

      try {
        const routed = await this.runTextBrain(
          [
            {
              role: 'system',
              content: [
                `You are ${narratorName}, creative Dungeon Master of ${placeName(params.world ?? GENERIC_WORLD_CONTEXT)} (${params.settings.narratorStyle} style).`,
                `Write crisp third-person English prose under 40 words.`,
                `FORBIDDEN clichés: NEVER list job titles like "the tapestry weaver", NEVER say "steps close to speak", NEVER say "part ways, carrying their thoughts", and NEVER repeat a recently used omen/prop.`,
              ].join('\n'),
            },
            { role: 'user', content: `${contextNotes}\n\n${taskInstruction}` },
          ],
          params.settings,
          { maxTokens: 80, temperature: 0.88, sanitizeName: narratorName, allowOmniFallback: true },
        );
        if (routed?.text && !isTextTooSimilar(routed.text, recentDmBeats, 0.5)) {
          recentDmBeats.push(routed.text);
          if (recentDmBeats.length > 8) recentDmBeats.shift();
          return routed.text;
        }
      } catch {
        // Fall through to expressive DM story-sim synthesizer
      }
    }

    const beat = synthesizeDungeonMasterBeat(params);
    recentDmBeats.push(beat);
    if (recentDmBeats.length > 8) recentDmBeats.shift();
    return beat;
  }

  async reflectMemory(params: {
    villager: VillagerConfig;
    transcript: string;
    settings: ModelSettings;
  }): Promise<string> {
    const msgs = [
      {
        role: 'system' as const,
        content: `Summarize this short village conversation from ${params.villager.name}'s first-person perspective in one concise sentence (max 22 words).`,
      },
      { role: 'user' as const, content: params.transcript },
    ];
    try {
      const routed = await this.runTextBrain(msgs, params.settings, {
        maxTokens: 55,
        temperature: 0.25,
        allowOmniFallback: true,
      });
      if (routed?.text) return routed.text;
    } catch {
      // fall through
    }
    const snippet = params.transcript.split('\n').slice(-1)[0] || '';
    return `Spoke with a neighbor: ${snippet.slice(0, 72)}`;
  }

  /**
   * Westworld-style World->NPC motivation step: reads the character's ongoing
   * world session (identity, memories, perceptions) and chooses who to seek out
   * or where to go next. Uses an active LLM when ready, or instant story-driven
   * selection so idle pacing stays responsive.
   */
  async decideVillagerNextAction(params: {
    villager: VillagerConfig;
    runtime: VillagerRuntime;
    otherNames: string[];
    landmarkNames: string[];
    /** Setting-specific knowledge; a neutral default is used when omitted. */
    world?: WorldContext;
    settings: ModelSettings;
  }): Promise<{ action: 'talk' | 'visit' | 'explore'; targetName?: string; motive: string }> {
    const { villager, runtime, otherNames, landmarkNames, settings } = params;
    const world = params.world ?? GENERIC_WORLD_CONTEXT;
    const avoidMotives = [
      ...(runtime.recentMotives ?? []),
      ...(runtime.worldFeed ?? []).slice(-4),
      runtime.currentIntention ?? '',
    ].filter(Boolean);
    const hasActiveWebGpu =
      omniEngine.isReady() ||
      minicpmEngine.isReady() ||
      bonsaiEngine.isReady() ||
      this.isTextModelReady();

    if (
      settings.inferenceMode !== 'story-sim' &&
      (hasActiveWebGpu || this.canUseExternalApi(settings))
    ) {
      const worldContext = [
        `Neighbors in ${placeName(world)}: ${otherNames.join(', ') || 'none'}`,
        `Landmarks: ${landmarkNames.join(', ') || 'Village Square'}`,
        avoidMotives.length
          ? `Already pursued recently (DO NOT repeat, rephrase, or continue chasing the exact same object—advance to a new thread or resolution):\n${avoidMotives.slice(-4).map((m) => `- ${m}`).join('\n')}`
          : `Opening plan: ${villager.plan}`,
        runtime.memories.length
          ? `Latest memory: ${runtime.memories[runtime.memories.length - 1].summary}`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      try {
        const routed = await this.runTextBrain(
          [
            {
              role: 'system',
              content: [
                `You are the inner restlessness of ${villager.name}. Keep your role implicit.`,
                `Pick a genuinely NEW next move—pivot topics, test a different neighbor, settle a matter, or explore a new corner. NEVER repeat any motive listed under "Already pursued recently".`,
                `Reply in ONE line using this exact format:`,
                `ACTION: talk:<NeighborName> OR visit:<LandmarkName> | MOTIVE: <6 to 12 word dramatic motive>`,
              ].join('\n'),
            },
            { role: 'user', content: worldContext },
          ],
          settings,
          { maxTokens: 52, temperature: 0.88, allowOmniFallback: true },
        );

        if (routed?.text) {
          const line = routed.text.trim();
          const talkMatch = line.match(/talk\s*:\s*([^|\n]+)/i);
          const visitMatch = line.match(/visit\s*:\s*([^|\n]+)/i);
          const motiveMatch = line.match(/motive\s*:\s*(.+)$/i);
          const candidateMotive =
            (motiveMatch?.[1] ?? '').replace(/^["']|["']$/g, '').trim().slice(0, 90);
          const motiveIsFresh =
            Boolean(candidateMotive) && !isTextTooSimilar(candidateMotive, avoidMotives, 0.5);

          if (talkMatch?.[1]) {
            const name = otherNames.find((n) =>
              talkMatch[1].toLowerCase().includes(n.toLowerCase()),
            );
            if (name && motiveIsFresh) {
              runtime.recentMotives = pushRing(runtime.recentMotives, candidateMotive);
              return { action: 'talk', targetName: name, motive: candidateMotive };
            }
          }
          if (visitMatch?.[1]) {
            const lm = landmarkNames.find((l) => visitMatch[1].toLowerCase().includes(placeKey(l)));
            if (lm && motiveIsFresh) {
              runtime.recentMotives = pushRing(runtime.recentMotives, candidateMotive);
              return { action: 'visit', targetName: lm, motive: candidateMotive };
            }
          }
          if (motiveIsFresh) {
            runtime.recentMotives = pushRing(runtime.recentMotives, candidateMotive);
            return { action: 'explore', motive: candidateMotive };
          }
        }
      } catch {
        // Fall through to deterministic story motivation
      }
    }

    // Emergent story-driven fallback motives (curiosity, hunches, rumors), filtered against recent loops
    const seed = this.clockNow() + villager.name.charCodeAt(0) + (runtime.recentMotives?.length ?? 0);
    if (otherNames.length > 0 && this.random() < 0.65) {
      const targetName = otherNames[Math.floor(this.random() * otherNames.length)];
      const socialMotives = [
        `Testing a new theory with ${targetName} before dusk`,
        `Asking ${targetName} what shifted near the outer gate`,
        `Settling an unspoken disagreement with ${targetName}`,
        `Comparing notes with ${targetName} after the latest tremor`,
        `Checking whether ${targetName} noticed someone slipping past early`,
        `Proposing a quiet pact to ${targetName} near the square`,
      ];
      const motive = pickFreshCandidate(socialMotives, avoidMotives, seed);
      runtime.recentMotives = pushRing(runtime.recentMotives, motive);
      return { action: 'talk', targetName, motive };
    }
    if (landmarkNames.length > 0 && this.random() < 0.68) {
      const targetName = landmarkNames[Math.floor(this.random() * landmarkNames.length)];
      const placeMotives = [
        `Checking odd lantern reflections around ${targetName}`,
        `Following fresh footprints leading past ${targetName}`,
        `Listening for rumors drifting through ${targetName}`,
        `Inspecting the stone markers around ${targetName}`,
        `Watching who approaches ${targetName} from the far ridge`,
        `Leaving a counter-sign beside ${targetName}`,
      ];
      const motive = pickFreshCandidate(placeMotives, avoidMotives, seed);
      runtime.recentMotives = pushRing(runtime.recentMotives, motive);
      return { action: 'visit', targetName, motive };
    }
    const wanderMotives = [
      `Watching the wind shift over the rooftops of ${placeName(world)}`,
      `Tracing a fresh hunch nobody else has voiced yet`,
      `Loitering along the side lane to gauge who hurries by`,
      `Counting lit shutters before the mist settles in`,
      `Taking the long loop around the perimeter wall`,
    ];
    const motive = pickFreshCandidate(wanderMotives, avoidMotives, seed);
    runtime.recentMotives = pushRing(runtime.recentMotives, motive);
    return { action: 'explore', motive };
  }

  refreshActiveSpatialMix() {
    if (!this.activePlayer || !this.activeSpatialResolver) return;
    const mix = this.activeSpatialResolver();
    this.activePlayer.setSpatial(mix.gain, mix.pan);
  }

  /**
   * Serializes all voice turns (Narrator/Scribe + Villagers) so speakers
   * finish speaking cleanly in turn without overlapping or cutting each other off.
   */
  private enqueueSpeechTurn<T>(fn: () => Promise<T>): Promise<T | undefined> {
    const enqueuedEpoch = this.speechEpoch;
    const run = this.speechQueue.then(async () => {
      if (enqueuedEpoch !== this.speechEpoch) return undefined;
      return fn();
    });
    this.speechQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Spoken voice reply using LFM3-Omni-2B (or Web Speech fallback),
   * strictly queued in turn and attenuated/panned by spatial proximity.
   */
  async speakLine(
    text: string,
    villager: VillagerConfig,
    settings: ModelSettings,
    spatialResolver?: () => SpatialMix,
    options: { preview?: boolean; preferLight?: boolean } = {},
  ): Promise<void> {
    const cleanSpeech = parseDialogueAndNarration(text, villager.name).display;
    if (!cleanSpeech.trim()) return;
    const said = speakableText(cleanSpeech, this.places);
    // A preview (a voice test in an editor) plays at once on audio of its own: it does not
    // wait behind the world's lines, and pausing the world does not hold it.
    const preview = Boolean(options.preview);

    const turn = async () => {
      const initialMix = spatialResolver?.() ?? { gain: 1, pan: 0, distance: 0, inRange: true };
      if (!initialMix.inRange) return;

      if (!preview) this.activeSpatialResolver = spatialResolver ?? null;
      const voice = getEffectiveVoice(villager, settings.worldLanguage);
      const setActiveSpeech = (info: Parameters<typeof this.setActiveSpeech>[0]) => {
        if (!preview) this.setActiveSpeech(info);
      };

      // Each engine is a step that says whether it spoke; they are tried in the chosen order.
      const tryApi = async (): Promise<boolean> => {
        if (!voiceApiReady(settings) || !settings.voiceProvider || !settings.voiceApiUrl) return false;
        setActiveSpeech({
          speakerId: villager.id,
          speakerName: villager.name,
          text: cleanSpeech,
          engine: 'api-tts',
          startedAt: Date.now(),
        });
        try {
          const synth = await synthesizeSpeechViaApi({
            provider: settings.voiceProvider,
            baseUrl: settings.voiceApiUrl,
            model: settings.voiceApiModel || 'tts-1',
            apiKey: settings.voiceApiKey,
            text: said,
            gender: voice.gender,
          });
          if (typeof AudioContext !== 'undefined') {
            const ctx = new AudioContext();
            const untrack = preview ? () => undefined : trackPlaybackContext(ctx);
            let src: AudioBufferSourceNode | null = null;
            let gainNode: GainNode | null = null;
            let panner: StereoPannerNode | null = null;
            try {
              const decoded = await ctx.decodeAudioData(synth.audioBuffer.slice(0));
              src = ctx.createBufferSource();
              src.buffer = decoded;
              gainNode = ctx.createGain();
              gainNode.gain.value = initialMix.gain;
              panner = ctx.createStereoPanner();
              panner.pan.value = initialMix.pan;
              src.connect(gainNode);
              gainNode.connect(panner);
              panner.connect(busInput(ctx, busFor(villager)));
              await new Promise<void>((resolve) => {
                src!.onended = () => resolve();
                src!.start();
              });
            } finally {
              if (src) {
                src.onended = null;
                try {
                  src.disconnect();
                } catch {
                  // ignore
                }
                src.buffer = null;
              }
              try {
                gainNode?.disconnect();
                panner?.disconnect();
              } catch {
                // ignore
              }
              untrack();
              await ctx.close().catch(() => undefined);
            }
          }
          this.log({
            channel: 'voice-api',
            level: 'success',
            title: `Voice API (${settings.voiceProvider} · ${villager.name})`,
            detail: cleanSpeech,
            durationMs: synth.durationMs,
          });
          if (this.activeSpeechInfo?.speakerId === villager.id && this.activeSpeechInfo?.text === cleanSpeech) {
            setActiveSpeech(null);
          }
          return true;
        } catch (err: any) {
          setActiveSpeech(null);
          this.log({
            channel: 'voice-api',
            level: 'warn',
            title: `Voice API fallback (${settings.voiceProvider})`,
            detail: err?.message || String(err),
          });
        }
        return false;
      };

      const tryOmni = async (): Promise<boolean> => {
        if (!omniEngine.isReady()) return false;
        const previewCtx = preview && typeof AudioContext !== 'undefined' ? new AudioContext() : undefined;
        const player = new StreamingPcmPlayer(
          omniEngine.audioSampleRate,
          () => {
            if (this.activePlayer === player) {
              this.activePlayer = null;
              this.activeSpatialResolver = null;
            }
          },
          initialMix,
          voice,
          previewCtx,
          busFor(villager),
        );
        if (!preview) this.activePlayer = player;
        setActiveSpeech({
          speakerId: villager.id,
          speakerName: villager.name,
          text: cleanSpeech,
          engine: 'omni',
          startedAt: Date.now(),
        });
        try {
          const res = await omniEngine.synthesizeSpeech(
            said,
            {
              voiceStyle: villager.voiceStyle,
              gender: voice.gender,
              language: voice.language,
              worldLanguage: settings.worldLanguage,
              instructionTemplate: settings.ttsInstructionTemplate,
            },
            (pcm) => {
              player.push(pcm);
            },
          );
          player.end();
          this.lastMetrics.lastOmniLatencyMs = res.durationMs;
          this.log({
            channel: 'lfm3-omni',
            level: 'success',
            title: `TTS (${villager.name} · ${voice.language} ${voice.gender})`,
            detail: `${cleanSpeech} [vol ${Math.round(initialMix.gain * 100)}%, pan ${initialMix.pan.toFixed(2)}, pitch ${voice.pitchSemitones >= 0 ? '+' : ''}${voice.pitchSemitones}st]`,
            durationMs: res.durationMs,
          });
          await player.waitForEnd();
          await previewCtx?.close().catch(() => undefined);
          if (this.activeSpeechInfo?.speakerId === villager.id && this.activeSpeechInfo?.text === cleanSpeech) {
            setActiveSpeech(null);
          }
          return true;
        } catch (err: any) {
          player.stop();
          await previewCtx?.close().catch(() => undefined);
          if (this.activePlayer === player) {
            this.activePlayer = null;
            this.activeSpatialResolver = null;
          }
          setActiveSpeech(null);
          this.log({
            channel: 'lfm3-omni',
            level: 'warn',
            title: 'Omni TTS failed',
            detail: err?.message || String(err),
          });
        }
        return false;
      };

      // The light voice (Phonon 31M) when Omni is not loaded: each character in a voice recipe of
      // their own, streamed as it is made.
      const tryPhonon = async (): Promise<boolean> => {
        if (!phononEngine.isReady()) return false;
        const previewCtx = preview && typeof AudioContext !== 'undefined' ? new AudioContext() : undefined;
        const recipe = phononRecipeFor(villager);
        // A flushed or stopped line stops being made, not only heard.
        const making = new AbortController();
        // Speed is the model's own; the player adds only pitch and warmth.
        const player = new StreamingPcmPlayer(
          24000,
          () => {
            making.abort();
            if (this.activePlayer === player) {
              this.activePlayer = null;
              this.activeSpatialResolver = null;
            }
          },
          initialMix,
          { ...voice, speakingRate: 1 },
          previewCtx,
          busFor(villager),
        );
        if (!preview) this.activePlayer = player;
        setActiveSpeech({
          speakerId: villager.id,
          speakerName: villager.name,
          text: cleanSpeech,
          engine: 'phonon',
          startedAt: Date.now(),
        });
        try {
          const started = Date.now();
          await phononEngine.speak(said, recipe, {
            speed: voice.speakingRate,
            onAudio: (pcm) => player.push(pcm),
            signal: making.signal,
          });
          player.end();
          this.log({
            channel: 'audio',
            level: 'success',
            title: `Light voice (${villager.name} · ${recipeVoiceKey(recipe)})`,
            detail: cleanSpeech,
            durationMs: Date.now() - started,
          });
          await player.waitForEnd();
          if (this.activeSpeechInfo?.speakerId === villager.id && this.activeSpeechInfo?.text === cleanSpeech) {
            setActiveSpeech(null);
          }
          return true;
        } catch (err: any) {
          player.stop();
          if (this.activePlayer === player) {
            this.activePlayer = null;
            this.activeSpatialResolver = null;
          }
          setActiveSpeech(null);
          // Stopped on purpose (flushed): nothing more to say.
          if (making.signal.aborted) return true;
          this.log({ channel: 'audio', level: 'warn', title: 'Light voice failed', detail: err?.message || String(err) });
        } finally {
          await previewCtx?.close().catch(() => undefined);
        }
        return false;
      };

      // The older light voice (Kokoro-82M), where Phonon cannot run.
      const tryKokoro = async (): Promise<boolean> => {
        if (!kokoroEngine.isReady()) return false;
        const previewCtx = preview && typeof AudioContext !== 'undefined' ? new AudioContext() : undefined;
        try {
          const kokoroVoice = kokoroVoiceFor(villager.id, voice);
          const { audio, sampleRate } = await kokoroEngine.synthesize(said, kokoroVoice, voice.speakingRate);
          // Speed is the model's own; the player adds only pitch and warmth.
          const player = new StreamingPcmPlayer(
            sampleRate,
            () => {
              if (this.activePlayer === player) {
                this.activePlayer = null;
                this.activeSpatialResolver = null;
              }
            },
            initialMix,
            { ...voice, speakingRate: 1 },
            previewCtx,
            busFor(villager),
          );
          if (!preview) this.activePlayer = player;
          setActiveSpeech({
            speakerId: villager.id,
            speakerName: villager.name,
            text: cleanSpeech,
            engine: 'kokoro',
            startedAt: Date.now(),
          });
          player.push(audio);
          player.end();
          this.log({
            channel: 'audio',
            level: 'success',
            title: `Light voice (${villager.name} · ${kokoroVoice})`,
            detail: cleanSpeech,
          });
          await player.waitForEnd();
          if (this.activeSpeechInfo?.speakerId === villager.id && this.activeSpeechInfo?.text === cleanSpeech) {
            setActiveSpeech(null);
          }
          return true;
        } catch (err: any) {
          setActiveSpeech(null);
          this.log({ channel: 'audio', level: 'warn', title: 'Light voice failed', detail: err?.message || String(err) });
        } finally {
          await previewCtx?.close().catch(() => undefined);
        }
        return false;
      };

      const tryBrowser = async (): Promise<boolean> => {
        setActiveSpeech({
          speakerId: villager.id,
          speakerName: villager.name,
          text: cleanSpeech,
          engine: 'webspeech',
          startedAt: Date.now(),
        });
        this.log({
          channel: 'audio',
          level: 'info',
          title: `Web Speech Fallback (${villager.name})`,
          detail: `${cleanSpeech} [vol ${Math.round(initialMix.gain * 100)}%]`,
        });
        try {
          await speakWebSpeechAsync(said, initialMix.gain, voice, { ignorePause: preview, bus: busFor(villager) });
        } finally {
          if (this.activeSpeechInfo?.speakerId === villager.id && this.activeSpeechInfo?.text === cleanSpeech) {
            setActiveSpeech(null);
          }
        }
        return true;
      };

      const steps: Record<VoiceEngineStep, () => Promise<boolean>> = {
        api: tryApi,
        omni: tryOmni,
        phonon: tryPhonon,
        kokoro: tryKokoro,
        browser: tryBrowser,
      };
      for (const step of voiceOrder(settings, { preferLight: options.preferLight })) {
        if (await steps[step]()) return;
      }
    };
    await (preview ? turn() : this.enqueueSpeechTurn(turn));
  }

  /**
   * Speaks an eavesdropped in-character inner thought softly in turn.
   */
  async speakThought(
    text: string,
    villager: VillagerConfig,
    settings: ModelSettings,
    spatialResolver?: () => SpatialMix,
  ): Promise<void> {
    if (!settings.eavesdropThoughts) return;
    const clean = parseDialogueAndNarration(text, villager.name).display.trim();
    if (!clean) return;
    const softResolver = spatialResolver
      ? () => {
          const mix = spatialResolver();
          return { ...mix, gain: mix.inRange ? Math.max(0.18, mix.gain * 0.65) : 0 };
        }
      : undefined;
    await this.speakLine(clean, villager, settings, softResolver);
  }

  /**
   * Speaks non-conversation narration (scene beats, stage directions, memory
   * reflections) using the Scribe / Narrator voice strictly in turn.
   */
  async speakNarration(
    text: string,
    settings: ModelSettings,
    spatialResolver?: () => SpatialMix,
  ): Promise<void> {
    if (!settings.narratorEnabled) return;
    const clean = text.trim();
    if (!clean) return;
    const narratorCfg = buildNarratorConfig(settings);
    await this.speakLine(clean, narratorCfg, settings, spatialResolver);
  }

  /** Holds or releases speech playback mid-utterance (used when the world is paused). */
  setSpeechPaused(paused: boolean) {
    setAudioPaused(paused);
  }

  /** Forgets the scene hooks already used, so a story started afresh may use them again. */
  resetStoryMemory() {
    recentDmBeats.length = 0;
  }

  flushAudioQueue() {
    this.speechEpoch += 1;
    this.speechQueue = Promise.resolve();
    this.activePlayer?.stop();
    this.activePlayer = null;
    this.activeSpatialResolver = null;
    this.setActiveSpeech(null);
    cancelActiveWebSpeech();
    this.log({
      channel: 'audio',
      level: 'info',
      title: 'Audio queue flushed & reset',
      detail: 'Cleared pending speech turns and reset browser/Omni playback.',
    });
  }

  stopSpeech() {
    this.flushAudioQueue();
  }

  /**
   * Handle user microphone audio sent to a villager via LFM3-Omni-2B.
   */
  async converseWithVoice(params: {
    villager: VillagerConfig;
    runtime: VillagerRuntime;
    audioBuffer: AudioBuffer;
    /** Setting-specific knowledge; a neutral default is used when omitted. */
    world?: WorldContext;
    settings: ModelSettings;
    onTextChunk?: (chunk: string) => void;
  }): Promise<{ userTranscript: string; replyText: string; durationMs: number }> {
    if (!omniEngine.isReady()) {
      throw new Error('Load LFM3-Omni-2B in the Monitor tab first to use live voice STT + TTS.');
    }

    // 1. Transcribe user audio cleanly for the conversation log
    const stt = await omniEngine.transcribeAudio(params.audioBuffer);
    this.log({
      channel: 'lfm3-omni',
      level: 'info',
      title: 'STT User Speech',
      detail: stt.text || '(inaudible)',
      durationMs: stt.durationMs,
    });

    // 2. Generate villager's interleaved voice + text response strictly in turn
    const voice = getEffectiveVoice(params.villager, params.settings.worldLanguage);
    const voiceInstruction = ttsInstruction(voice.language, params.settings.worldLanguage, voice.gender, params.settings.ttsInstructionTemplate);
    const systemPrompt = [
      `You are ${params.villager.name}, the ${params.villager.role} in the ${describeSetting(params.world ?? GENERIC_WORLD_CONTEXT)}.`,
      params.villager.identity,
      voiceInstruction,
      `Respond naturally to the visitor in 1 to 2 short spoken sentences. NEVER utter or prefix your own name.`,
    ].join(' ');

    // Omni voices its reply as it writes it when it is the voice that speaks first; otherwise
    // the reply is written here and spoken by the chosen voice afterwards.
    const omniVoice = omniSpeaksFirst(params.settings);
    const runReply = async () => {
      const player = omniVoice
        ? new StreamingPcmPlayer(
            omniEngine.audioSampleRate,
            () => {
              if (this.activePlayer === player) {
                this.activePlayer = null;
              }
            },
            undefined,
            voice,
            undefined,
            busFor(params.villager),
          )
        : null;
      this.activePlayer = player;

      try {
        const res = await omniEngine.respondMultimodal({
          systemPrompt,
          audio: params.audioBuffer,
          voice: omniVoice,
          onTextChunk: params.onTextChunk,
          onAudioChunk: (pcm) => player?.push(pcm),
        });
        player?.end();
        if (player) {
          await player.waitForEnd();
        }
        const cleanReply = parseDialogueAndNarration(res.text, params.villager.name).display;
        this.lastMetrics.lastOmniLatencyMs = res.durationMs;
        this.log({
          channel: 'lfm3-omni',
          level: 'success',
          title: `Omni Reply (${params.villager.name})`,
          detail: cleanReply,
          durationMs: res.durationMs,
        });
        return {
          userTranscript: stt.text || '[Voice message]',
          replyText: cleanReply,
          durationMs: res.durationMs,
        };
      } catch (err) {
        player?.stop();
        throw err;
      }
    };

    if (omniVoice) {
      const turned = await this.enqueueSpeechTurn(runReply);
      if (turned) return turned;
      return runReply();
    }
    const reply = await runReply();
    if (voiceOn(params.settings) && reply.replyText.trim()) {
      await this.speakLine(reply.replyText, params.villager, params.settings);
    }
    return reply;
  }
}

const recentDmBeats: string[] = [];
let dmBeatCursor = Math.floor(Math.random() * 6);

const DM_ENCOUNTER_OPENINGS = [
  (a: string, b: string, place: string) =>
    `Woodsmoke curls sideways across ${place}, carrying the sting of cedar pitch; ${a} spots something folded inside ${b}'s sleeve.`,
  (a: string, b: string, place: string) =>
    `For three heartbeats the distant millwheel stops creaking above ${place}, and in that sudden hush ${a} locks eyes with ${b}.`,
  (a: string, b: string, place: string) =>
    `Someone has chalked an unfamiliar tally mark onto the stones beside ${place}; ${a} arrives just as ${b} kneels to inspect it.`,
  (a: string, b: string, place: string) =>
    `A stray gust scatters dried marigold petals past ${place}, catching ${a} mid-stride while ${b} tries to hide a half-sealed note.`,
  (a: string, b: string, place: string) =>
    `Frogs along the creek bank fall dead silent near ${place}, drawing a sharp glance between ${a} and ${b} before either speaks.`,
  (a: string, b: string, place: string) =>
    `A brass key tumbles from a roof eaves gutter near ${place}, chiming sharply between ${a} and ${b} as both stop short.`,
  (a: string, b: string, place: string) =>
    `A bell rope sways once without a breeze above ${place}; ${a} halts beside ${b} as cool mist drifts across the cobbles.`,
  (a: string, b: string, place: string) =>
    `Muddy bootprints lead right up to the steps of ${place} and vanish—${a} catches ${b} measuring the stride length.`,
];

const DM_ENCOUNTER_CLOSINGS = [
  (a: string, b: string, place: string) =>
    `${a} glances toward the shadows beyond ${place}, leaving ${b} with more questions than answers as the breeze picks up again.`,
  (a: string, b: string, place: string) =>
    `With a wry look neither will quite forget, ${a} pockets an unspoken pact while ${b} turns back toward ${place}.`,
  (a: string, b: string, place: string) =>
    `Just beyond ${place}, a shutter clicks softly shut—proof someone else caught the tail end of what ${a} and ${b} traded.`,
  (a: string, b: string, place: string) =>
    `The tension loosens by a single degree, though ${a} and ${b} both know the rumor around ${place} is only half-buried.`,
];

function synthesizeDungeonMasterBeat(params: {
  phase: 'opening' | 'closing';
  villagerA: VillagerConfig;
  runtimeA: VillagerRuntime;
  villagerB: VillagerConfig;
  runtimeB: VillagerRuntime;
  landmarkName: string;
  world?: WorldContext;
}): string {
  const { phase, villagerA, villagerB, landmarkName } = params;
  const world = params.world ?? GENERIC_WORLD_CONTEXT;
  const idx = dmBeatCursor++;
  const values = { a: villagerA.name, b: villagerB.name, place: landmarkName };
  const worldBeats = (
    phase === 'opening' ? world.storyLines.openingBeats : world.storyLines.closingBeats
  ).map((template) => fillTemplate(template, values));
  const genericBeats = (phase === 'opening' ? DM_ENCOUNTER_OPENINGS : DM_ENCOUNTER_CLOSINGS).map(
    (fn) => fn(villagerA.name, villagerB.name, landmarkName),
  );
  return pickFreshCandidate([...worldBeats, ...genericBeats], recentDmBeats, idx);
}

/** Scripted lines the world pack offers this character for the current scene. */
function buildWorldLineCandidates(
  world: WorldContext,
  villager: VillagerConfig,
  partnerName: string,
  dmBeat: string,
  lastTextLower: string,
): string[] {
  const sceneText = `${lastTextLower} ${dmBeat}`;
  const templates = [
    ...selectLines(world.storyLines.characterLines[villager.id], sceneText),
    ...world.storyLines.sharedLines.flatMap((pool) => selectLines(pool, sceneText)),
  ];
  return templates.map((template) => fillTemplate(template, { partner: shortName({ name: partnerName }) }));
}

/** Plain hellos and small talk, for before the story is set. `{name}` is the one greeted. */
const GREETING_LINES = [
  'Good morning, {name}! A fine day for it.',
  'Ah, {name}, how is your family keeping?',
  'Well met, {name}. The air smells of hay today.',
  'Hello, {name}! Off to the square, are you?',
  'Peace on your house, {name}.',
  'Good day, {name}. Mind the mud by the lane.',
  '{name}! I was hoping I would see you this morning.',
  'A blessing on your bread today, {name}.',
];

/** Canned lines said lately anywhere in the village, newest last. */
const recentVillageLines: string[] = [];
let villageLineCursor = 0;

function synthesizeStorySimReply(
  villager: VillagerConfig,
  partnerName: string,
  history: ChatMessage[],
  avoidLines: string[] = [],
  world: WorldContext = GENERIC_WORLD_CONTEXT,
  greetings = false,
): string {
  // A canned line is not said twice in the village in a while, by anyone: two talks running at
  // once would otherwise pick the same line, only the name changed.
  const avoid = [...avoidLines, ...recentVillageLines];
  const callName = shortName({ name: partnerName });
  const pick = (pool: string[], seed: number) => {
    const start = seed + villageLineCursor++;
    const anyFresh = pool.some((c) => !isTextTooSimilar(c, avoid, 0.52));
    // Every line has been said lately: the one said longest ago.
    const lastSaid = (c: string) => avoid.map((l) => isTextTooSimilar(c, [l], 0.52)).lastIndexOf(true);
    const line =
      anyFresh
        ? pickFreshCandidate(pool, avoid, start)
        : [...pool].sort((x, y) => lastSaid(x) - lastSaid(y))[0] ?? '';
    recentVillageLines.push(line);
    if (recentVillageLines.length > 24) recentVillageLines.shift();
    return line;
  };
  if (greetings) {
    const first = partnerName.split(/\s+/)[0] || partnerName;
    return pick(
      GREETING_LINES.map((l) => l.replace('{name}', first)),
      history.length + villager.name.charCodeAt(0) + avoidLines.length,
    );
  }
  const spokenHistory = history.filter((m) => m.kind !== 'narration');
  const dmBeat = [...history].reverse().find((m) => m.kind === 'narration')?.text.toLowerCase() ?? '';
  const last = spokenHistory[spokenHistory.length - 1];
  const turn = spokenHistory.length;
  const seed = turn + villager.name.charCodeAt(0) + avoidLines.length;
  const lastTextLower = last?.text.toLowerCase() ?? '';
  const personaLines = buildWorldLineCandidates(world, villager, callName, dmBeat, lastTextLower);

  // React directly to concrete DM scene hooks when opening (unless we've already used that reaction)
  if (!last) {
    const openers: string[] = [...personaLines];
    if (dmBeat.includes('key')) {
      openers.push(`Hold on, ${callName}—did that brass key just drop out of nowhere, or did somebody leave it on purpose?`);
    }
    if (dmBeat.includes('tally') || dmBeat.includes('chalk')) {
      openers.push(`Tell me honestly, ${callName}: did you draw that mark on the stone, or is someone keeping score on us?`);
    }
    if (dmBeat.includes('note') || dmBeat.includes('sleeve')) {
      openers.push(`Don't tuck that folded paper away on my account, ${callName}. Who sent word without signing it?`);
    }
    if (dmBeat.includes('millwheel') || dmBeat.includes('hush') || dmBeat.includes('silent')) {
      openers.push(`Did you hear everything go dead quiet just now, ${callName}? Even the birds stopped mid-note.`);
    }
    if (dmBeat.includes('pitch') || dmBeat.includes('smoke')) {
      openers.push(`That's juniper smoke, not ordinary hearth pine—someone down the lane is burning something they shouldn't be, ${callName}.`);
    }
    openers.push(
      `You look like you've been dodging half the village since morning, ${callName}. What are you actually up to?`,
      `Never mind the weather, ${callName}—have you noticed how quiet the far gate gets after midday?`,
      `Good timing, ${callName}. Let's settle this before half the square tries to guess what we're arguing about.`,
    );
    return pick(openers, seed);
  }

  const lower = lastTextLower;
  const candidates: string[] = [...personaLines];
  if (lower.includes('key') || lower.includes('lock') || lower.includes('box')) {
    candidates.push(`If it fits the old cellar latch by the mill, we're not telling a soul until nightfall—agreed, ${callName}?`);
  }
  if (lower.includes('mark') || lower.includes('rumor') || lower.includes('note') || lower.includes('secret')) {
    candidates.push(`Keep your voice down, ${callName}. Half of ${placeName(world)} pretends not to watch the lanes, yet every door has ears.`);
  }
  if (lower.includes('?')) {
    candidates.push(
      `I wouldn't bet coin on the harmless answer, ${callName}—look closely at who's been hanging near the square since dawn.`,
      `Maybe, though I swear somebody shifted the lantern posts last night when the fog rolled in.`,
      `Ask me again after sunset, ${callName}. Right now I'd rather see what turns up first.`,
    );
  }
  candidates.push(
    `Wait—say that last part again, ${callName}. Because if that's true, someone lied at the fire last night.`,
    `You don't fool me for a second, ${callName}, though I'll play along if you watch my back near the river.`,
    `Make me a wager then: by dusk we'll know who stirred up that dust behind the windmill.`,
    `Fair enough, ${callName}. Meet me past the hearth before everyone else wakes up—I want a straight answer next time.`,
    `Let's drop the guesswork, ${callName}—walk with me past the creek and see for yourself.`,
  );
  return pick(candidates, seed);
}

let dmNarrationCursor = 0;

function resetStoryEngineState() {
  recentDmBeats.length = 0;
  recentVillageLines.length = 0;
  villageLineCursor = 0;
  dmBeatCursor = 0;
  dmNarrationCursor = 0;
}

function synthesizeStorySimNarration(
  prompt: string,
  sceneContext: string,
  settings: ModelSettings,
): string {
  const cleanPrompt = prompt.replace(/@[\p{L}\p{N}_-]+/gu, '').trim();
  const lines = sceneContext.split('\n').filter(Boolean);
  const locationLine = lines.find((l) => l.startsWith('Focal location:'));
  const focalPlace = locationLine ? locationLine.replace('Focal location:', '').trim() : 'Village Square';
  const nearbyActors = lines
    .filter((l) => l.startsWith('- '))
    .map((l) => l.replace(/^- /, '').split(' (')[0].trim())
    .filter(Boolean);
  const flowLines = lines
    .filter((l) => l.startsWith('> '))
    .map((l) => l.replace(/^> /, '').trim())
    .filter(Boolean);

  const actorA = nearbyActors[dmNarrationCursor % Math.max(1, nearbyActors.length)] ?? 'Someone';
  const actorB =
    nearbyActors.length > 1
      ? nearbyActors[(dmNarrationCursor + 1) % nearbyActors.length]
      : undefined;
  const recentEcho = flowLines[flowLines.length - 1];
  dmNarrationCursor += 1;

  if (/secret|rumor|trouble|happen|what|describe|look|scene|where|who/i.test(cleanPrompt)) {
    const twists = [
      `Around ${focalPlace}, a loose shutter rattles without wind while ${actorA} lingers over an ordinary errand${actorB ? `—watching ${actorB} out of the corner of an eye` : ''}.`,
      `Lantern oil hangs sharp in the air near ${focalPlace}; ${recentEcho ? `after "${recentEcho.slice(0, 56)}", ` : ''}an unspoken bargain hums beneath polite small talk.`,
      `Fresh mud prints skirt ${focalPlace} without reaching any doorway, and ${actorA} pauses as if counting footsteps.`,
    ];
    return twists[dmNarrationCursor % twists.length];
  }

  if (settings.narratorStyle === 'chronicler') {
    return cleanPrompt
      ? `Near ${focalPlace}, word of "${cleanPrompt.slice(0, 68)}" ripples past the fences, drawing sharp glances from ${actorA}${actorB ? ` toward ${actorB}` : ''}.`
      : `Around ${focalPlace}, two shadows cross paths just out of earshot while ${actorA} keeps an unspoken tally.`;
  }
  if (settings.narratorStyle === 'storybook') {
    return cleanPrompt
      ? `The wind turns across ${focalPlace} at "${cleanPrompt.slice(0, 64)}"—rafter bells murmur as ${actorA} catches the shift in the air.`
      : `Twilight brushes copper across the roofs of ${focalPlace}, carrying a faint whistle where no boat is moored.`;
  }
  return cleanPrompt
    ? `At those words near ${focalPlace}—"${cleanPrompt.slice(0, 64)}"—the air tightens with intrigue, and ${actorA}${actorB ? ` and ${actorB}` : ''} tilt toward an unspoken turn.`
    : `Above ${focalPlace}, a tarnished coin clinks onto the cobbles beside ${actorA}, daring someone nearby to claim it first.`;
}

export const brainRouter = new BrainRouter();

/**
 * How to call the person in front of you. People in a village rarely say a whole name: they say
 * the first name, call it out ("Stoyane!", "Lamio"), put a title to it ("Baba Rada"), or use none.
 */
function addressLine(partnerName: string): string {
  const short = shortName({ name: partnerName });
  if (short === partnerName.trim()) return '';
  return `When you speak to ${partnerName}, call them as people here do: "${short}", a called-out or fond form of it, a title with it, or no name at all. Do not say the full name "${partnerName}".`;
}
