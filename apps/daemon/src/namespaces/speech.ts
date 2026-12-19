// The `speech` namespace: downloadable on-device neural TTS (Kokoro-82M) & STT (Parakeet TDT 0.6B v3,
// Whisper Large v3 Turbo, Whisper Base), optional Custom OpenAI-compatible endpoints with Keychain-backed
// API keys (`service:speech-tts`, `service:speech-stt`), macOS System fallbacks, and transcript cleanup.
import {z} from 'zod';
import type {Bindings} from '../bindings.ts';
import type {Daemon} from '../daemon.ts';
import {recordTraceSpan} from './diagnostics.ts';
import {findSpeechModel, STT_MODELS, TTS_MODELS} from '../speech/catalog.ts';
import {holdsReference, secretReferences} from '../secret-references.ts';
import {
  endpointHostOf,
  getSpeechCredentialStatus,
  patchSpeechConfig,
  readSpeechConfig,
  registerSpeechBindings,
  resolveAccountId,
  resolveConnectedSpeechProviderApiKey,
  resolveSpeechApiKey,
  saveSpeechApiKey,
} from '../speech/config.ts';
import {
  buildSpeechCatalogView,
  cancelSpeechModelDownload,
  deleteSpeechModel,
  getSpeechDownloadStates,
  installedModelPaths,
  isRuntimeInstalled,
  startSpeechModelDownload,
} from '../speech/models.ts';
import {cleanTranscriptText, detectLocalCliSttEngine, detectLocalSttEngines, testCustomSttEndpoint, transcribeAudio} from '../speech/stt.ts';
import {listLocalTtsEngines, synthesizeSpeech, testCustomTtsEndpoint} from '../speech/tts.ts';
import type {Core} from '../trpc/core.ts';
import type {ProcedureRecord} from '../trpc/placeholders.ts';

export const NEEDS_BINDINGS = true;

const byokSchema = z.object({
  provider: z.enum(['openai', 'elevenlabs']),
  apiKey: z.string().min(1).max(4096),
  model: z.string().min(1).max(128).optional(),
  voiceId: z.string().min(1).max(128).optional(),
}).strict();

const accountIdSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ttsModeSchema = z.enum(['local', 'system', 'custom']);
const sttModeSchema = z.enum(['local', 'local-cli', 'system', 'custom']);
const ttsFormatSchema = z.enum(['mp3', 'wav', 'opus', 'aac', 'flac']);

export function create(core: Core, daemon: Daemon, bindings: Bindings): ProcedureRecord {
  registerSpeechBindings(daemon, bindings);
  const {publicProcedure} = core;

  const buildStatus = async (accountId?: number, dictationOnly = false) => {
    const id = resolveAccountId(daemon, accountId);
    const detectedCliStt = detectLocalCliSttEngine() ?? null;
    const catalog = buildSpeechCatalogView(daemon);
    let config = readSpeechConfig(daemon, id);

    // Self-heal missing/corrupt local models so selection never stays pointed at an engine that cannot run.
    const fallbackNotice: {tts?: 'missing'; stt?: 'missing'} = {};
    if (config.tts.mode === 'local') {
      const ok = isRuntimeInstalled(daemon) && Boolean(installedModelPaths(daemon, config.tts.modelId));
      if (!ok) {
        const fallback = isRuntimeInstalled(daemon) ? TTS_MODELS.find(m => Boolean(installedModelPaths(daemon, m.id))) : undefined;
        config = patchSpeechConfig(daemon, {
          tts: fallback ? {modelId: fallback.id} : {mode: 'system', voice: ''},
        }, id, {bumpSelectionRevision: false});
        if (!fallback) fallbackNotice.tts = 'missing';
      }
    }
    if (config.stt.mode === 'local') {
      const ok = isRuntimeInstalled(daemon) && Boolean(installedModelPaths(daemon, config.stt.modelId));
      if (!ok) {
        const fallback = isRuntimeInstalled(daemon) ? STT_MODELS.find(m => Boolean(installedModelPaths(daemon, m.id))) : undefined;
        config = patchSpeechConfig(daemon, {
          stt: fallback ? {modelId: fallback.id} : {mode: 'system'},
        }, id, {bumpSelectionRevision: false});
        if (!fallback) fallbackNotice.stt = 'missing';
      }
    } else if (config.stt.mode === 'local-cli' && !detectedCliStt) {
      config = patchSpeechConfig(daemon, {stt: {mode: 'system'}}, id, {bumpSelectionRevision: false});
      fallbackNotice.stt = 'missing';
    }

    // Opening or refocusing a chat only needs the dictation selection and
    // readiness. Keep voice discovery, credentials and download details in Settings.
    if (dictationOnly) {
      const {mode, modelId, custom} = config.stt;
      return {
        config: {stt: {mode, modelId, custom: {baseUrl: custom.baseUrl}}},
        detectedCliStt,
        runtime: {installed: catalog.runtime.installed},
        catalog: {stt: catalog.stt.map(({id, shortName, installed}) => ({id, shortName, installed}))},
      };
    }

    const [tts, credentials] = await Promise.all([
      listLocalTtsEngines(daemon),
      getSpeechCredentialStatus(daemon, bindings, id),
    ]);
    const sttEngines = detectLocalSttEngines(daemon);
    const downloads = getSpeechDownloadStates(daemon);
    const hasLocalTts = tts.engines.some(engine => engine !== 'macos-say');
    const hasLocalStt = sttEngines.some(engine => engine !== 'macos-native');
    const hasCustomStt = config.stt.mode === 'custom' && Boolean(config.stt.custom.baseUrl);

    return {
      ttsEngines: tts.engines,
      defaultVoice: tts.defaultVoice,
      voices: tts.voices,
      sttEngines,
      detectedCliStt,
      hasLocalWhisper: hasLocalStt || hasCustomStt,
      hasLocalTts,
      hasLocalStt,
      runtime: catalog.runtime,
      catalog: {tts: catalog.tts, stt: catalog.stt},
      downloads,
      config,
      credentials,
      ...(Object.keys(fallbackNotice).length ? {fallbackNotice} : {}),
    };
  };

  return {
    status: publicProcedure
      .input(z.object({accountId: accountIdSchema.optional(), dictationOnly: z.boolean().optional()}).strict().optional())
      .query(async ({input}) => {
        const started = performance.now();
        const result = await buildStatus(input?.accountId, input?.dictationOnly);
        recordTraceSpan({name: 'speech.status', durationMs: performance.now() - started, ok: true});
        return result;
      }),

    updateConfig: publicProcedure
      .input(z.object({
        accountId: accountIdSchema.optional(),
        tts: z.object({
          mode: ttsModeSchema.optional(),
          modelId: z.string().min(1).max(128).optional(),
          voice: z.string().max(128).optional(),
          rate: z.number().min(0.5).max(2.5).optional(),
          skipCodeBlocks: z.boolean().optional(),
          custom: z.object({
            baseUrl: z.string().max(1024).optional(),
            model: z.string().max(128).optional(),
            voice: z.string().max(128).optional(),
            responseFormat: ttsFormatSchema.optional(),
            authHeader: z.string().max(128).optional(),
          }).strict().optional(),
        }).strict().optional(),
        stt: z.object({
          mode: sttModeSchema.optional(),
          modelId: z.string().min(1).max(128).optional(),
          language: z.string().max(16).optional(),
          stripFillers: z.boolean().optional(),
          applyCorrections: z.boolean().optional(),
          custom: z.object({
            baseUrl: z.string().max(1024).optional(),
            model: z.string().max(128).optional(),
            language: z.string().max(16).optional(),
            authHeader: z.string().max(128).optional(),
          }).strict().optional(),
        }).strict().optional(),
      }).strict())
      .mutation(async ({input}) => {
        const prev = readSpeechConfig(daemon, input.accountId);
        const config = patchSpeechConfig(daemon, {
          ...(input.tts ? {tts: {
            ...(input.tts.mode !== undefined ? {mode: input.tts.mode} : {}),
            ...(input.tts.modelId !== undefined ? {modelId: input.tts.modelId} : {}),
            ...(input.tts.voice !== undefined ? {voice: input.tts.voice} : {}),
            ...(input.tts.rate !== undefined ? {rate: input.tts.rate} : {}),
            ...(input.tts.skipCodeBlocks !== undefined ? {skipCodeBlocks: input.tts.skipCodeBlocks} : {}),
            ...(input.tts.custom ? {custom: {
              ...(input.tts.custom.baseUrl !== undefined ? {baseUrl: input.tts.custom.baseUrl} : {}),
              ...(input.tts.custom.model !== undefined ? {model: input.tts.custom.model} : {}),
              ...(input.tts.custom.voice !== undefined ? {voice: input.tts.custom.voice} : {}),
              ...(input.tts.custom.responseFormat !== undefined ? {responseFormat: input.tts.custom.responseFormat} : {}),
              ...(input.tts.custom.authHeader !== undefined ? {authHeader: input.tts.custom.authHeader} : {}),
            }} : {}),
          }} : {}),
          ...(input.stt ? {stt: {
            ...(input.stt.mode !== undefined ? {mode: input.stt.mode} : {}),
            ...(input.stt.modelId !== undefined ? {modelId: input.stt.modelId} : {}),
            ...(input.stt.language !== undefined ? {language: input.stt.language} : {}),
            ...(input.stt.stripFillers !== undefined ? {stripFillers: input.stt.stripFillers} : {}),
            ...(input.stt.applyCorrections !== undefined ? {applyCorrections: input.stt.applyCorrections} : {}),
            ...(input.stt.custom ? {custom: {
              ...(input.stt.custom.baseUrl !== undefined ? {baseUrl: input.stt.custom.baseUrl} : {}),
              ...(input.stt.custom.model !== undefined ? {model: input.stt.custom.model} : {}),
              ...(input.stt.custom.language !== undefined ? {language: input.stt.custom.language} : {}),
              ...(input.stt.custom.authHeader !== undefined ? {authHeader: input.stt.custom.authHeader} : {}),
            }} : {}),
          }} : {}),
        }, input.accountId);
        // Clear any stale Keychain key bound to a previous host when switching custom endpoints to a different host.
        const hostSwitched = (before: string, after: string) =>
          Boolean(before.trim() && after.trim() && endpointHostOf(before).toLowerCase() !== endpointHostOf(after).toLowerCase());
        if (input.tts?.custom?.baseUrl !== undefined && hostSwitched(prev.tts.custom.baseUrl, config.tts.custom.baseUrl)) {
          await saveSpeechApiKey(daemon, bindings, 'tts', null, input.accountId);
        }
        if (input.stt?.custom?.baseUrl !== undefined && hostSwitched(prev.stt.custom.baseUrl, config.stt.custom.baseUrl)) {
          await saveSpeechApiKey(daemon, bindings, 'stt', null, input.accountId);
        }
        return {config};
      }),

    setApiKey: publicProcedure
      .input(z.object({
        accountId: accountIdSchema.optional(),
        target: z.enum(['tts', 'stt']),
        apiKey: z.string().max(4096).nullable(),
      }).strict())
      .mutation(async ({input}) => {
        const credentials = await saveSpeechApiKey(daemon, bindings, input.target, input.apiKey, input.accountId);
        return {credentials};
      }),

    downloadModel: publicProcedure
      .input(z.object({
        accountId: accountIdSchema.optional(),
        modelId: z.string().min(1).max(128),
        activateOnComplete: z.boolean().optional(),
      }).strict())
      .mutation(async ({input}) => {
        const spec = findSpeechModel(input.modelId);
        const activate = input.activateOnComplete !== false;
        const startConfig = readSpeechConfig(daemon, input.accountId);
        const startRev = spec?.kind === 'tts' ? startConfig.tts.selectionRevision : startConfig.stt.selectionRevision;
        const {state} = startSpeechModelDownload(daemon, input.modelId, {
          onComplete: () => {
            if (!spec || !activate) return;
            const current = readSpeechConfig(daemon, input.accountId);
            // Auto-switch on download unless the user explicitly chose another engine while waiting.
            if (spec.kind === 'tts') {
              if (current.tts.selectionRevision !== startRev) return;
              const nextVoice = /^[a-z]{2}_[a-z0-9_-]+$/i.test(current.tts.voice) ? current.tts.voice : 'af_heart';
              patchSpeechConfig(daemon, {
                tts: {mode: 'local', modelId: spec.id, voice: nextVoice},
              }, input.accountId, {bumpSelectionRevision: false});
            } else {
              if (current.stt.selectionRevision !== startRev) return;
              patchSpeechConfig(daemon, {
                stt: {mode: 'local', modelId: spec.id},
              }, input.accountId, {bumpSelectionRevision: false});
            }
          },
        });
        return {download: state};
      }),

    cancelDownload: publicProcedure
      .input(z.object({
        modelId: z.string().min(1).max(128),
      }).strict())
      .mutation(async ({input}) => {
        return {cancelled: cancelSpeechModelDownload(daemon, input.modelId)};
      }),

    deleteModel: publicProcedure
      .input(z.object({
        accountId: accountIdSchema.optional(),
        modelId: z.string().min(1).max(128),
      }).strict())
      .mutation(async ({input}) => {
        const spec = findSpeechModel(input.modelId);
        const current = readSpeechConfig(daemon, input.accountId);
        const wasActive = Boolean(
          spec
          && ((spec.kind === 'tts' && current.tts.mode === 'local' && current.tts.modelId === spec.id)
            || (spec.kind === 'stt' && current.stt.mode === 'local' && current.stt.modelId === spec.id)),
        );
        const deleted = await deleteSpeechModel(daemon, input.modelId);
        if (spec && wasActive) {
          if (spec.kind === 'tts') {
            patchSpeechConfig(daemon, {
              tts: {mode: 'system', modelId: TTS_MODELS[0]!.id, voice: ''},
            }, input.accountId);
          } else {
            patchSpeechConfig(daemon, {
              stt: {mode: 'system', modelId: STT_MODELS[0]!.id},
            }, input.accountId);
          }
        }
        return {deleted, wasActive, status: await buildStatus(input.accountId)};
      }),

    testCustomEndpoint: publicProcedure
      .input(z.object({
        accountId: accountIdSchema.optional(),
        target: z.enum(['tts', 'stt']),
        baseUrl: z.string().max(1024).optional(),
        apiKey: z.string().max(4096).optional(),
        model: z.string().max(128).optional(),
        voice: z.string().max(128).optional(),
        responseFormat: ttsFormatSchema.optional(),
        language: z.string().max(16).optional(),
        authHeader: z.string().max(128).optional(),
      }).strict())
      .mutation(async ({input}) => {
        const started = performance.now();
        const saved = readSpeechConfig(daemon, input.accountId);
        const savedBaseUrl = input.target === 'tts' ? saved.tts.custom.baseUrl : saved.stt.custom.baseUrl;
        const targetBaseUrl = input.baseUrl ?? savedBaseUrl;
        const rawInputKey = input.apiKey?.trim();
        let key: string | undefined;
        try {
          if (rawInputKey) {
            key = holdsReference(rawInputKey)
              ? await (await secretReferences(daemon)).resolveValue(rawInputKey, {fresh: true})
              : rawInputKey;
          } else {
            const hostChanged = Boolean(
              savedBaseUrl.trim()
              && targetBaseUrl.trim()
              && endpointHostOf(savedBaseUrl).toLowerCase() !== endpointHostOf(targetBaseUrl).toLowerCase(),
            );
            // Never forward a saved key from a previous host when testing a different host; use its connected Models key if any.
            key = hostChanged
              ? await resolveConnectedSpeechProviderApiKey(daemon, bindings, targetBaseUrl, input.accountId)
              : await resolveSpeechApiKey(daemon, bindings, input.target, input.accountId, {endpointUrl: targetBaseUrl});
          }
        } catch (error) {
          return {
            ok: false,
            latencyMs: Math.round(performance.now() - started),
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (input.target === 'tts') {
          const authHeader = input.authHeader !== undefined ? input.authHeader : saved.tts.custom.authHeader;
          return testCustomTtsEndpoint({
            baseUrl: targetBaseUrl,
            apiKey: key,
            model: input.model ?? saved.tts.custom.model,
            voice: input.voice ?? saved.tts.custom.voice,
            responseFormat: input.responseFormat ?? saved.tts.custom.responseFormat,
            ...(authHeader ? {authHeader} : {}),
          });
        }
        const authHeader = input.authHeader !== undefined ? input.authHeader : saved.stt.custom.authHeader;
        return testCustomSttEndpoint({
          baseUrl: targetBaseUrl,
          apiKey: key,
          model: input.model ?? saved.stt.custom.model,
          language: input.language ?? saved.stt.custom.language,
          ...(authHeader ? {authHeader} : {}),
        });
      }),

    synthesize: publicProcedure.input(z.object({
      accountId: accountIdSchema.optional(),
      text: z.string().min(1).max(200_000),
      fromWordIndex: z.number().int().min(0).optional(),
      voice: z.string().min(1).max(128).optional(),
      engine: z.enum(['auto', 'kokoro', 'piper', 'macos-say', 'custom', 'openai', 'elevenlabs']).optional(),
      modelId: z.string().min(1).max(128).optional(),
      rate: z.number().min(0.5).max(2.5).optional(),
      skipCodeBlocks: z.boolean().optional(),
      readMath: z.boolean().optional(),
      byok: byokSchema.optional(),
    }).strict()).mutation(async ({input}) => {
      const started = performance.now();
      try {
        const result = await synthesizeSpeech(daemon, {
          ...(input.accountId !== undefined ? {accountId: input.accountId} : {}),
          text: input.text,
          ...(input.fromWordIndex !== undefined ? {fromWordIndex: input.fromWordIndex} : {}),
          ...(input.voice !== undefined ? {voice: input.voice} : {}),
          ...(input.engine !== undefined ? {engine: input.engine} : {}),
          ...(input.modelId !== undefined ? {modelId: input.modelId} : {}),
          ...(input.rate !== undefined ? {rate: input.rate} : {}),
          ...(input.skipCodeBlocks !== undefined ? {skipCodeBlocks: input.skipCodeBlocks} : {}),
          ...(input.readMath !== undefined ? {readMath: input.readMath} : {}),
          ...(input.byok !== undefined ? {byok: {
            provider: input.byok.provider,
            apiKey: input.byok.apiKey,
            ...(input.byok.model !== undefined ? {model: input.byok.model} : {}),
            ...(input.byok.voiceId !== undefined ? {voiceId: input.byok.voiceId} : {}),
          }} : {}),
        }, {bindings});
        recordTraceSpan({name: 'speech.synthesize', durationMs: performance.now() - started, ok: true, detail: result.engine});
        return result;
      } catch (error) {
        recordTraceSpan({name: 'speech.synthesize', durationMs: performance.now() - started, ok: false, error: error instanceof Error ? error.message : String(error)});
        throw error;
      }
    }),

    transcribe: publicProcedure.input(z.object({
      accountId: accountIdSchema.optional(),
      audioBase64: z.string().max(40_000_000).optional(),
      rawText: z.string().max(100_000).optional(),
      engine: z.enum(['auto', 'local', 'local-cli', 'custom', 'macos-native']).optional(),
      modelId: z.string().min(1).max(128).optional(),
      language: z.string().min(2).max(16).optional(),
      vocabulary: z.array(z.string().max(128)).max(100).optional(),
      stripFillers: z.boolean().optional(),
      applyCorrections: z.boolean().optional(),
      trimSilence: z.boolean().optional(),
    }).strict()).mutation(async ({input}) => {
      const started = performance.now();
      try {
        const result = await transcribeAudio(daemon, {
          ...(input.accountId !== undefined ? {accountId: input.accountId} : {}),
          ...(input.audioBase64 !== undefined ? {audioBase64: input.audioBase64} : {}),
          ...(input.rawText !== undefined ? {rawText: input.rawText} : {}),
          ...(input.engine !== undefined ? {engine: input.engine} : {}),
          ...(input.modelId !== undefined ? {modelId: input.modelId} : {}),
          ...(input.language !== undefined ? {language: input.language} : {}),
          ...(input.vocabulary !== undefined ? {vocabulary: input.vocabulary} : {}),
          ...(input.stripFillers !== undefined ? {stripFillers: input.stripFillers} : {}),
          ...(input.applyCorrections !== undefined ? {applyCorrections: input.applyCorrections} : {}),
          ...(input.trimSilence !== undefined ? {trimSilence: input.trimSilence} : {}),
        }, {bindings});
        recordTraceSpan({name: 'speech.transcribe', durationMs: performance.now() - started, ok: true, detail: result.engine});
        return result;
      } catch (error) {
        recordTraceSpan({name: 'speech.transcribe', durationMs: performance.now() - started, ok: false, error: error instanceof Error ? error.message : String(error)});
        throw error;
      }
    }),

    cleanTranscript: publicProcedure.input(z.object({
      text: z.string().max(100_000),
      stripFillers: z.boolean().optional(),
      applyCorrections: z.boolean().optional(),
    }).strict()).mutation(async ({input}) => {
      return cleanTranscriptText(input.text, {
        ...(input.stripFillers !== undefined ? {stripFillers: input.stripFillers} : {}),
        ...(input.applyCorrections !== undefined ? {applyCorrections: input.applyCorrections} : {}),
      });
    }),
  } as ProcedureRecord;
}
