// Verified publisher-pinned catalog for Aux's downloadable on-device speech runtime and neural TTS / STT models.
// Every archive is fetched directly from official k2-fsa/sherpa-onnx GitHub releases and SHA-256 verified before install.

export type SpeechModelKind = 'tts' | 'stt';
export type SpeechModelArchitecture = 'kokoro' | 'nemo-transducer' | 'whisper';

export interface SpeechRuntimeSpec {
  readonly id: string;
  readonly version: string;
  readonly license: string;
  readonly url: string;
  readonly sizeBytes: number;
  readonly extractedBytes: number;
  readonly sha256: string;
  readonly dirName: string;
}

export interface SpeechModelSpec {
  readonly id: string;
  readonly kind: SpeechModelKind;
  readonly architecture: SpeechModelArchitecture;
  readonly name: string;
  readonly shortName: string;
  readonly license: string;
  readonly sizeBytes: number;
  readonly extractedBytes: number;
  readonly sha256: string;
  readonly url: string;
  readonly dirName: string;
  readonly languageCount: number;
  readonly requiredFiles: readonly string[];
  readonly files:
    | {
      readonly kind: 'kokoro';
      readonly model: string;
      readonly voices: string;
      readonly tokens: string;
      readonly lexicons: readonly string[];
    }
    | {
      readonly kind: 'nemo-transducer';
      readonly encoder: string;
      readonly decoder: string;
      readonly joiner: string;
      readonly tokens: string;
    }
    | {
      readonly kind: 'whisper';
      readonly encoder: string;
      readonly decoder: string;
      readonly tokens: string;
    };
}

export interface KokoroVoiceSpec {
  readonly id: string;
  readonly sid: number;
  readonly name: string;
  readonly locale: string;
  readonly gender: 'female' | 'male';
  readonly featured?: boolean;
}

export const SHERPA_RUNTIME_SPEC: SpeechRuntimeSpec = {
  id: 'sherpa-onnx-v2.0.4-osx-arm64',
  version: '2.0.4',
  license: 'Apache-2.0',
  url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-osx-arm64-shared.tar.bz2',
  sizeBytes: 32_212_661,
  extractedBytes: 90_000_000,
  sha256: 'c90764fa60b1a9df34e67e2770a41d1f55e7e412c0f8a38cf43415b5ab8e028e',
  dirName: 'sherpa-onnx-v2.0.4-osx-arm64-shared',
};

/** 25 European languages supported natively by NVIDIA Parakeet TDT 0.6B v3. */
export const PARAKEET_V3_LANGUAGES: ReadonlySet<string> = new Set([
  'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu',
  'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk',
]);

export const TTS_MODELS: readonly SpeechModelSpec[] = [
  {
    id: 'kokoro-v1-int8',
    kind: 'tts',
    architecture: 'kokoro',
    name: 'Kokoro 82M',
    shortName: 'Kokoro 82M',
    license: 'Apache-2.0',
    sizeBytes: 132_353_410,
    extractedBytes: 165_000_000,
    sha256: '72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2',
    dirName: 'kokoro-int8-multi-lang-v1_0',
    languageCount: 9,
    requiredFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'lexicon-gb-en.txt'],
    files: {
      kind: 'kokoro',
      model: 'model.int8.onnx',
      voices: 'voices.bin',
      tokens: 'tokens.txt',
      lexicons: ['lexicon-us-en.txt', 'lexicon-gb-en.txt'],
    },
  },
];

export const STT_MODELS: readonly SpeechModelSpec[] = [
  {
    id: 'parakeet-tdt-0.6b-v3',
    kind: 'stt',
    architecture: 'nemo-transducer',
    name: 'Parakeet TDT 0.6B v3',
    shortName: 'Parakeet v3',
    license: 'CC-BY-4.0',
    sizeBytes: 487_211_443,
    extractedBytes: 680_000_000,
    sha256: '1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
    dirName: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    languageCount: 25,
    requiredFiles: ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'],
    files: {
      kind: 'nemo-transducer',
      encoder: 'encoder.int8.onnx',
      decoder: 'decoder.int8.onnx',
      joiner: 'joiner.int8.onnx',
      tokens: 'tokens.txt',
    },
  },
  {
    id: 'whisper-large-v3-turbo',
    kind: 'stt',
    architecture: 'whisper',
    name: 'Whisper Large v3 Turbo',
    shortName: 'Whisper Turbo',
    license: 'MIT',
    sizeBytes: 563_790_207,
    extractedBytes: 1_050_000_000,
    sha256: 'b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-turbo.tar.bz2',
    dirName: 'sherpa-onnx-whisper-turbo',
    languageCount: 99,
    requiredFiles: ['turbo-encoder.int8.onnx', 'turbo-decoder.int8.onnx', 'turbo-tokens.txt'],
    files: {
      kind: 'whisper',
      encoder: 'turbo-encoder.int8.onnx',
      decoder: 'turbo-decoder.int8.onnx',
      tokens: 'turbo-tokens.txt',
    },
  },
  {
    id: 'whisper-base',
    kind: 'stt',
    architecture: 'whisper',
    name: 'Whisper Base',
    shortName: 'Whisper Base',
    license: 'MIT',
    sizeBytes: 207_557_382,
    extractedBytes: 380_000_000,
    sha256: '911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-base.tar.bz2',
    dirName: 'sherpa-onnx-whisper-base',
    languageCount: 99,
    requiredFiles: ['base-encoder.int8.onnx', 'base-decoder.int8.onnx', 'base-tokens.txt'],
    files: {
      kind: 'whisper',
      encoder: 'base-encoder.int8.onnx',
      decoder: 'base-decoder.int8.onnx',
      tokens: 'base-tokens.txt',
    },
  },
];

export const ALL_SPEECH_MODELS: readonly SpeechModelSpec[] = [...TTS_MODELS, ...STT_MODELS];

export function findSpeechModel(modelId: string): SpeechModelSpec | undefined {
  return ALL_SPEECH_MODELS.find(model => model.id === modelId);
}

/** Exact speaker ID table from Kokoro v1.0 ONNX metadata (`0..53`). Featured studio voices appear first in UI selectors. */
export const KOKORO_VOICES: readonly KokoroVoiceSpec[] = [
  {id: 'af_heart', sid: 3, name: 'Heart', locale: 'en-US', gender: 'female', featured: true},
  {id: 'af_bella', sid: 2, name: 'Bella', locale: 'en-US', gender: 'female', featured: true},
  {id: 'af_nova', sid: 7, name: 'Nova', locale: 'en-US', gender: 'female', featured: true},
  {id: 'af_sarah', sid: 9, name: 'Sarah', locale: 'en-US', gender: 'female', featured: true},
  {id: 'af_sky', sid: 10, name: 'Sky', locale: 'en-US', gender: 'female', featured: true},
  {id: 'af_nicole', sid: 6, name: 'Nicole', locale: 'en-US', gender: 'female', featured: true},
  {id: 'am_adam', sid: 11, name: 'Adam', locale: 'en-US', gender: 'male', featured: true},
  {id: 'am_michael', sid: 16, name: 'Michael', locale: 'en-US', gender: 'male', featured: true},
  {id: 'am_echo', sid: 12, name: 'Echo', locale: 'en-US', gender: 'male', featured: true},
  {id: 'am_fenrir', sid: 14, name: 'Fenrir', locale: 'en-US', gender: 'male', featured: true},
  {id: 'am_liam', sid: 15, name: 'Liam', locale: 'en-US', gender: 'male', featured: true},
  {id: 'am_onyx', sid: 17, name: 'Onyx', locale: 'en-US', gender: 'male', featured: true},
  {id: 'bf_emma', sid: 21, name: 'Emma', locale: 'en-GB', gender: 'female', featured: true},
  {id: 'bf_isabella', sid: 22, name: 'Isabella', locale: 'en-GB', gender: 'female', featured: true},
  {id: 'bm_george', sid: 26, name: 'George', locale: 'en-GB', gender: 'male', featured: true},
  {id: 'bm_lewis', sid: 27, name: 'Lewis', locale: 'en-GB', gender: 'male', featured: true},
  {id: 'af_alloy', sid: 0, name: 'Alloy', locale: 'en-US', gender: 'female'},
  {id: 'af_aoede', sid: 1, name: 'Aoede', locale: 'en-US', gender: 'female'},
  {id: 'af_jessica', sid: 4, name: 'Jessica', locale: 'en-US', gender: 'female'},
  {id: 'af_kore', sid: 5, name: 'Kore', locale: 'en-US', gender: 'female'},
  {id: 'af_river', sid: 8, name: 'River', locale: 'en-US', gender: 'female'},
  {id: 'am_eric', sid: 13, name: 'Eric', locale: 'en-US', gender: 'male'},
  {id: 'am_puck', sid: 18, name: 'Puck', locale: 'en-US', gender: 'male'},
  {id: 'am_santa', sid: 19, name: 'Santa', locale: 'en-US', gender: 'male'},
  {id: 'bf_alice', sid: 20, name: 'Alice', locale: 'en-GB', gender: 'female'},
  {id: 'bf_lily', sid: 23, name: 'Lily', locale: 'en-GB', gender: 'female'},
  {id: 'bm_daniel', sid: 24, name: 'Daniel', locale: 'en-GB', gender: 'male'},
  {id: 'bm_fable', sid: 25, name: 'Fable', locale: 'en-GB', gender: 'male'},
  {id: 'ef_dora', sid: 28, name: 'Dora', locale: 'es-ES', gender: 'female'},
  {id: 'em_alex', sid: 29, name: 'Alex', locale: 'es-ES', gender: 'male'},
  {id: 'em_santa', sid: 53, name: 'Santa', locale: 'es-ES', gender: 'male'},
  {id: 'ff_siwis', sid: 30, name: 'Siwis', locale: 'fr-FR', gender: 'female'},
  {id: 'hf_alpha', sid: 31, name: 'Alpha', locale: 'hi-IN', gender: 'female'},
  {id: 'hf_beta', sid: 32, name: 'Beta', locale: 'hi-IN', gender: 'female'},
  {id: 'hm_omega', sid: 33, name: 'Omega', locale: 'hi-IN', gender: 'male'},
  {id: 'hm_psi', sid: 34, name: 'Psi', locale: 'hi-IN', gender: 'male'},
  {id: 'if_sara', sid: 35, name: 'Sara', locale: 'it-IT', gender: 'female'},
  {id: 'im_nicola', sid: 36, name: 'Nicola', locale: 'it-IT', gender: 'male'},
  {id: 'jf_alpha', sid: 37, name: 'Alpha', locale: 'ja-JP', gender: 'female'},
  {id: 'jf_gongitsune', sid: 38, name: 'Gongitsune', locale: 'ja-JP', gender: 'female'},
  {id: 'jf_nezumi', sid: 39, name: 'Nezumi', locale: 'ja-JP', gender: 'female'},
  {id: 'jf_tebukuro', sid: 40, name: 'Tebukuro', locale: 'ja-JP', gender: 'female'},
  {id: 'jm_kumo', sid: 41, name: 'Kumo', locale: 'ja-JP', gender: 'male'},
  {id: 'pf_dora', sid: 42, name: 'Dora', locale: 'pt-BR', gender: 'female'},
  {id: 'pm_alex', sid: 43, name: 'Alex', locale: 'pt-BR', gender: 'male'},
  {id: 'pm_santa', sid: 44, name: 'Santa', locale: 'pt-BR', gender: 'male'},
  {id: 'zf_xiaobei', sid: 45, name: 'Xiaobei', locale: 'zh-CN', gender: 'female'},
  {id: 'zf_xiaoni', sid: 46, name: 'Xiaoni', locale: 'zh-CN', gender: 'female'},
  {id: 'zf_xiaoxiao', sid: 47, name: 'Xiaoxiao', locale: 'zh-CN', gender: 'female'},
  {id: 'zf_xiaoyi', sid: 48, name: 'Xiaoyi', locale: 'zh-CN', gender: 'female'},
  {id: 'zm_yunjian', sid: 49, name: 'Yunjian', locale: 'zh-CN', gender: 'male'},
  {id: 'zm_yunxi', sid: 50, name: 'Yunxi', locale: 'zh-CN', gender: 'male'},
  {id: 'zm_yunxia', sid: 51, name: 'Yunxia', locale: 'zh-CN', gender: 'male'},
  {id: 'zm_yunyang', sid: 52, name: 'Yunyang', locale: 'zh-CN', gender: 'male'},
];

const KOKORO_VOICE_BY_ID = new Map(KOKORO_VOICES.map(voice => [voice.id, voice]));

export function findKokoroVoice(id: string | undefined): KokoroVoiceSpec | undefined {
  return id ? KOKORO_VOICE_BY_ID.get(id.trim()) : undefined;
}
