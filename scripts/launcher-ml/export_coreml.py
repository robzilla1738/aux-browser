#!/usr/bin/env python3
"""Export, palettize, compile, and verify the calibrated 6-class CoreML intent router.

Builds the 4-layer BERT-Mini CoreML MIL program directly from the calibrated checkpoint's
safetensors weights (mirroring scripts/memory-helper/build_model.py for zero TorchScript
version brittleness), applies grouped k-means weight palettization, compiles to
intent-router-64.mlmodelc (<= 6.0 MB), and verifies all acceptance gates on the strictly
held-out 600-query benchmark in cases.json.
"""

import argparse
import json
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import coremltools as ct
import coremltools.optimize as cto
import numpy as np
import torch
from coremltools.converters.mil import Builder as mb
from coremltools.converters.mil.mil import types
from safetensors.numpy import load_file as load_safetensors
from sklearn.metrics import classification_report, f1_score
from transformers import AutoModelForSequenceClassification, AutoTokenizer

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BENCH_CASES = HERE / 'cases.json'
MAX_LENGTH = 64
INTENT_LABELS = [
    'navigate_local',
    'web_search',
    'ask_aux',
    'ask_page_context',
    'command_or_setting',
    'recall',
]


def dir_size_bytes(path: Path) -> int:
    return sum(p.stat().st_size for p in path.rglob('*') if p.is_file())


def softmax(x: np.ndarray) -> np.ndarray:
    shifted = x - np.max(x, axis=-1, keepdims=True)
    exps = np.exp(shifted)
    return exps / np.sum(exps, axis=-1, keepdims=True)


def app_category(bundle_id: str | None) -> str:
    if not bundle_id:
        return 'other'
    if bundle_id.startswith('dev.aux.'):
        return 'aux'
    if bundle_id in (
        'com.apple.dt.Xcode', 'com.todesktop.230313mzl4w4u92', 'com.exafunction.windsurf',
        'com.mitchellh.ghostty', 'com.googlecode.iterm2', 'com.apple.Terminal',
    ) or bundle_id.startswith(('com.microsoft.VSCode', 'dev.zed.Zed', 'dev.warp.Warp', 'com.jetbrains.', 'com.sublimetext.')):
        return 'code'
    if bundle_id in (
        'com.apple.finder', 'com.apple.Preview', 'md.obsidian', 'notion.id', 'com.apple.TextEdit',
    ) or bundle_id.startswith('com.apple.iWork.'):
        return 'files'
    if bundle_id in (
        'com.tinyspeck.slackmacgap', 'com.hnc.Discord', 'com.apple.MobileSMS', 'com.apple.mail',
        'ru.keepcoder.Telegram', 'net.whatsapp.WhatsApp', 'com.microsoft.teams2', 'com.linear',
    ):
        return 'chat'
    return 'other'


def load_bench_cases(bench_path: Path) -> list[dict]:
    return json.loads(bench_path.read_text())['cases']


def exact_stage0_lex_buckets() -> dict[str, int]:
    """Score every case with the extension's own lexical matcher, so evaluation sees the launcher's tier."""
    raw = subprocess.check_output(['node', str(HERE / 'lexical-tiers.mjs'), str(BENCH_CASES)], cwd=ROOT, text=True)
    return json.loads(raw)


def format_case_input(case: dict, lex_bucket: int) -> str:
    ctx = case['context']
    surface = case['surface']
    p = 1 if ctx.get('pageAvailable') else 0
    t = min(2, max(0, int(ctx.get('selectedTabCount', 0))))
    a = app_category((ctx.get('invokingApp') or {}).get('bundleId'))
    q = re.sub(r'\s+', ' ', case['query'].strip().lower())
    return f'[s={surface} p={p} t={t} a={a} l={lex_bucket}] {q}'


def bert_classifier_program(weights: dict[str, np.ndarray], config: dict, seq_len: int = MAX_LENGTH):
    """Exact 4-layer BERT-Mini classifier graph in CoreML MIL."""
    hidden_size = int(config['hidden_size'])
    num_heads = int(config['num_attention_heads'])
    head_dim = hidden_size // num_heads
    num_layers = int(config['num_hidden_layers'])
    eps = np.float32(config.get('layer_norm_eps', 1e-12))

    # Exact unpadded word embeddings (30522x256): 256 is divisible by 128 so per-block int4 needs zero padding rows!
    word_emb = weights['bert.embeddings.word_embeddings.weight'].astype(np.float32)
    pos_plus_type = (
        weights['bert.embeddings.position_embeddings.weight'][:seq_len].astype(np.float32)
        + weights['bert.embeddings.token_type_embeddings.weight'][0:1].astype(np.float32)
    )[None, :, :]  # (1, seq_len, hidden_size)

    def ln(x, prefix: str):
        return mb.layer_norm(
            x=x,
            axes=[-1],
            gamma=weights[f'{prefix}.weight'].astype(np.float32),
            beta=weights[f'{prefix}.bias'].astype(np.float32),
            epsilon=eps,
        )

    def linear(x, prefix: str, name: str | None = None):
        kwargs = dict(
            x=x,
            weight=weights[f'{prefix}.weight'].astype(np.float32),
            bias=weights[f'{prefix}.bias'].astype(np.float32),
        )
        if name is not None:
            kwargs['name'] = name
        return mb.linear(**kwargs)

    @mb.program(
        input_specs=[
            mb.TensorSpec(shape=(1, seq_len), dtype=types.int32),
            mb.TensorSpec(shape=(1, seq_len), dtype=types.int32),
        ],
        opset_version=ct.target.macOS15,
    )
    def program(input_ids, attention_mask):
        tok_emb = mb.gather(x=word_emb, indices=input_ids, axis=0)
        hidden = ln(mb.add(x=tok_emb, y=pos_plus_type), 'bert.embeddings.LayerNorm')

        mask_f = mb.cast(x=attention_mask, dtype='fp32')
        pad_bias = mb.mul(x=mb.sub(x=np.float32(1.0), y=mask_f), y=np.float32(-10000.0))
        attn_bias = mb.reshape(x=pad_bias, shape=[1, 1, 1, seq_len])
        scale = np.float32(head_dim ** -0.5)

        for layer in range(num_layers):
            lp = f'bert.encoder.layer.{layer}'
            q = linear(hidden, f'{lp}.attention.self.query')
            k = linear(hidden, f'{lp}.attention.self.key')
            v = linear(hidden, f'{lp}.attention.self.value')

            q = mb.transpose(x=mb.reshape(x=q, shape=[1, seq_len, num_heads, head_dim]), perm=[0, 2, 1, 3])
            k = mb.transpose(x=mb.reshape(x=k, shape=[1, seq_len, num_heads, head_dim]), perm=[0, 2, 1, 3])
            v = mb.transpose(x=mb.reshape(x=v, shape=[1, seq_len, num_heads, head_dim]), perm=[0, 2, 1, 3])

            scores = mb.add(x=mb.mul(x=mb.matmul(x=q, y=k, transpose_y=True), y=scale), y=attn_bias)
            probs = mb.softmax(x=scores, axis=-1)
            ctx = mb.matmul(x=probs, y=v)
            ctx = mb.reshape(x=mb.transpose(x=ctx, perm=[0, 2, 1, 3]), shape=[1, seq_len, hidden_size])

            attn_out = ln(mb.add(x=linear(ctx, f'{lp}.attention.output.dense'), y=hidden), f'{lp}.attention.output.LayerNorm')
            inter = mb.gelu(x=linear(attn_out, f'{lp}.intermediate.dense'))
            hidden = ln(mb.add(x=linear(inter, f'{lp}.output.dense'), y=attn_out), f'{lp}.output.LayerNorm')

        # CLS token pooling -> tanh(pooler.dense) -> calibrated classifier (1/T already folded in!)
        cls_tok = mb.squeeze(x=mb.slice_by_size(x=hidden, begin=[0, 0, 0], size=[1, 1, hidden_size]), axes=[1])
        pooled = mb.tanh(x=linear(cls_tok, 'bert.pooler.dense'))
        return linear(pooled, 'classifier', name='logits')

    return program


def compress_model(mlmodel):
    """Per-block int4 compression matching train_router.py's QAT grid (sym blk128 emb, asym blk16 linear, FP16 classifier)."""
    config = cto.coreml.OptimizationConfig(
        op_type_configs={
            'gather': cto.coreml.OpLinearQuantizerConfig(
                mode='linear_symmetric',
                dtype='int4',
                granularity='per_block',
                block_size=128,
                weight_threshold=2048,
            ),
            'linear': cto.coreml.OpLinearQuantizerConfig(
                mode='linear',
                dtype='int4',
                granularity='per_block',
                block_size=16,
                weight_threshold=2048,
            ),
        }
    )
    return cto.coreml.linear_quantize_weights(mlmodel, config=config)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--checkpoint', type=Path, default=ROOT / 'out/launcher-ml/checkpoint')
    parser.add_argument('--out', type=Path, default=ROOT / 'out/launcher-ml/router-artifact')
    parser.add_argument('--signals-out', type=Path, default=ROOT / 'out/launcher-ml/bench-router-signals.json')
    parser.add_argument('--nbits', type=int, default=4)
    parser.add_argument('--group-size', type=int, default=16)
    args = parser.parse_args()

    config = json.loads((args.checkpoint / 'config.json').read_text())
    weights = load_safetensors(str(args.checkpoint / 'model.safetensors'))
    tokenizer = AutoTokenizer.from_pretrained(args.checkpoint)
    pt_model = AutoModelForSequenceClassification.from_pretrained(args.checkpoint).eval()

    base_mlmodel = ct.convert(
        bert_classifier_program(weights, config, MAX_LENGTH),
        convert_to='mlprogram',
        minimum_deployment_target=ct.target.macOS15,
        compute_precision=ct.precision.FLOAT16,
        skip_model_load=True,
    )

    quantized = compress_model(base_mlmodel)

    if args.out.exists():
        shutil.rmtree(args.out)
    args.out.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix='export-router-') as scratch:
        package = Path(scratch) / 'intent-router-64.mlpackage'
        quantized.save(str(package))
        subprocess.run(['xcrun', 'coremlcompiler', 'compile', str(package), str(args.out)], check=True)

    compiled = args.out / 'intent-router-64.mlmodelc'
    shutil.copyfile(args.checkpoint / 'router-vocab.txt', args.out / 'router-vocab.txt')
    shutil.copyfile(args.checkpoint / 'ROUTER-LICENSE.txt', args.out / 'ROUTER-LICENSE.txt')

    size_bytes = dir_size_bytes(compiled)
    size_mb = size_bytes / (1024 * 1024)
    print(f'Compiled {compiled}: {size_mb:.2f} MB ({size_bytes} bytes)')

    coreml_model = ct.models.CompiledMLModel(str(compiled), compute_units=ct.ComputeUnit.CPU_AND_NE)

    cases = load_bench_cases(BENCH_CASES)
    lex_buckets = exact_stage0_lex_buckets()
    gold, pred = [], []
    pt_diffs = []
    pt_agree = 0
    signals = {}
    cmd_t_non_ask = 0
    cmd_t_false_ask = 0
    mini_strong_local = 0
    mini_false_hijack = 0

    for i, c in enumerate(cases):
        lex_bucket = lex_buckets[c['id']]
        text = format_case_input(c, lex_bucket)
        enc = tokenizer(text, truncation=True, padding='max_length', max_length=MAX_LENGTH, return_tensors='np')
        ids_np = enc['input_ids'].astype(np.int32)
        mask_np = enc['attention_mask'].astype(np.int32)
        out = coreml_model.predict({'input_ids': ids_np, 'attention_mask': mask_np})
        logits = np.asarray(out['logits'], dtype=np.float32).reshape(-1)
        probs = softmax(logits)

        with torch.no_grad():
            pt_logits = pt_model(input_ids=torch.from_numpy(ids_np.astype(np.int64)), attention_mask=torch.from_numpy(mask_np.astype(np.int64))).logits.numpy().reshape(-1)
        pt_probs = softmax(pt_logits)
        pt_diffs.append(float(np.max(np.abs(pt_probs - probs))))
        if int(np.argmax(pt_probs)) == int(np.argmax(probs)):
            pt_agree += 1

        gold_idx = INTENT_LABELS.index(c['intent'])
        pred_idx = int(np.argmax(probs))
        gold.append(gold_idx)
        pred.append(pred_idx)
        signals[c['id']] = {'intentProbs': [round(float(x), 6) for x in probs]}

        if c['surface'] == 'cmd-t':
            is_ask_target = c['expectedRoute'] in ('ask-aux', 'ask-page')
            has_strong = lex_bucket >= 2
            routed_ask = (not has_strong) and (
                (c['context'].get('pageAvailable') and probs[3] >= 0.82) or probs[2] >= 0.85
            )
            if not is_ask_target:
                cmd_t_non_ask += 1
                if routed_ask:
                    cmd_t_false_ask += 1
        else:
            if c['slice'] in ('navigate_local', 'quick_answer', 'ambiguous_boundary'):
                mini_strong_local += 1
                has_strong = lex_bucket >= 2
                routed_ask = (not has_strong) and ((probs[2] + probs[3]) >= 0.65)
                if routed_ask:
                    mini_false_hijack += 1

    sample_enc = tokenizer(
        '[s=cmd-t p=1 t=0 a=aux l=0] draft a polite follow up email declining the vendor renewal',
        truncation=True, padding='max_length', max_length=MAX_LENGTH, return_tensors='np',
    )
    sample_feed = {
        'input_ids': sample_enc['input_ids'].astype(np.int32),
        'attention_mask': sample_enc['attention_mask'].astype(np.int32),
    }
    for _ in range(50):
        coreml_model.predict(sample_feed)
    times_ms = []
    for _ in range(300):
        t0 = time.perf_counter()
        coreml_model.predict(sample_feed)
        times_ms.append((time.perf_counter() - t0) * 1000.0)
    times_ms.sort()
    p50_ms = times_ms[len(times_ms) // 2]
    p95_ms = times_ms[int(len(times_ms) * 0.95)]

    macro_f1 = float(f1_score(gold, pred, average='macro'))
    cmd_t_false_ask_rate = cmd_t_false_ask / max(1, cmd_t_non_ask)
    mini_false_hijack_rate = mini_false_hijack / max(1, mini_strong_local)

    pt_agree_rate = pt_agree / len(cases)
    pt_mean_diff = float(np.mean(pt_diffs))
    pt_max_diff = float(max(pt_diffs))
    summary = {
        'modelSizeBytes': size_bytes,
        'modelSizeMB': round(size_mb, 3),
        'quantization': 'sym-int4-blk128-emb + asym-int4-blk16-linear + fp16-classifier',
        'ptVsCoremlAgreeRate': round(pt_agree_rate, 5),
        'ptVsCoremlMeanProbDiff': round(pt_mean_diff, 5),
        'ptVsCoremlMaxProbDiff': round(pt_max_diff, 5),
        'heldoutCases': len(cases),
        'heldoutMacroF1': round(macro_f1, 5),
        'cmdTFalseAskRate': round(cmd_t_false_ask_rate, 5),
        'miniFalseHijackRate': round(mini_false_hijack_rate, 5),
        'warmLatencyP50Ms': round(p50_ms, 3),
        'warmLatencyP95Ms': round(p95_ms, 3),
        'classificationReport': classification_report(gold, pred, target_names=INTENT_LABELS, output_dict=True),
        'gates': {
            'sizeUnder6MB': size_mb <= 6.0,
            'ptParityAgreeAtLeast99Pct': pt_agree_rate >= 0.99,
            'ptParityMeanDiffUnder005': pt_mean_diff < 0.005,
            'macroF1AtLeast95': macro_f1 >= 0.95,
            'cmdTFalseAskUnder2Pct': cmd_t_false_ask_rate < 0.02,
            'miniFalseHijackUnder1Pct': mini_false_hijack_rate < 0.01,
            'warmP95Under3Ms': p95_ms < 3.0,
        },
    }
    args.signals_out.parent.mkdir(parents=True, exist_ok=True)
    args.signals_out.write_text(json.dumps({'signals': signals, 'latency': {'p50Ms': round(p50_ms, 3), 'p95Ms': round(p95_ms, 3)}}, indent=2) + '\n')
    eval_path = args.out.parent / 'router-eval.json'
    eval_path.write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps({k: v for k, v in summary.items() if k != 'classificationReport'}, indent=2))

    misses = []
    for c, g, p_i in zip(cases, gold, pred):
        if g != p_i:
            misses.append({'id': c['id'], 'surface': c['surface'], 'query': c['query'], 'gold': INTENT_LABELS[g], 'pred': INTENT_LABELS[p_i], 'probs': signals[c['id']]['intentProbs']})
    if misses:
        print(f'Misclassifications ({len(misses)} / {len(cases)}):')
        for m in misses[:25]:
            print(' ', m)

    if not all(summary['gates'].values()):
        raise SystemExit(f'Router acceptance gates failed: {summary["gates"]}')


if __name__ == '__main__':
    main()
