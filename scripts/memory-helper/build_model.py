#!/usr/bin/env python3
"""Compile Aux's offline retrieval model from the publisher's Bekko release."""

from __future__ import annotations

import hashlib
import json
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path
from urllib.request import urlretrieve

REVISION = 'c721113d59a1d91b447450324f51c4b3332c924a'
MODEL_URL = f'https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m/resolve/{REVISION}'
MODEL_ID = f'bekko-a8m@{REVISION}:aux-coreml-f32-512:v1'
MODEL_INPUTS = {
    'config.json': '950f344b034bb96a6ac3da045b1cd5ba037c08d8e4978471d407324622f8878e',
    'model.safetensors': '5db74812b69eb6c17845f5ecaab533e6e0816877fcf9639a25dd187862d0e885',
    'tokenizer.json': '8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392',
}
DIMENSIONS = 384
LENGTHS = (64, 512)


def json_bytes(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def acquire(destination: Path):
    destination.mkdir(parents=True, exist_ok=True)
    for name, digest in MODEL_INPUTS.items():
        target = destination / name
        if not target.exists():
            with tempfile.TemporaryDirectory(dir=destination, prefix='.download-') as work:
                staged = Path(work) / name
                urlretrieve(f'{MODEL_URL}/{name}', staged)
                with staged.open('rb') as handle:
                    if hashlib.file_digest(handle, 'sha256').hexdigest() != digest:
                        raise ValueError(f'Publisher download failed integrity check: {name}')
                staged.replace(target)
        with target.open('rb') as handle:
            if hashlib.file_digest(handle, 'sha256').hexdigest() != digest:
                raise ValueError(f'Cached publisher file failed integrity check: {target}')


def read_weights(source: Path) -> dict[str, np.ndarray]:
    import numpy as np

    with source.open('rb') as handle:
        metadata_size = struct.unpack('<Q', handle.read(8))[0]
        metadata = json.loads(handle.read(metadata_size))
    weights = {}
    for name, entry in metadata.items():
        if name == '__metadata__':
            continue
        if entry['dtype'] != 'BF16':
            raise ValueError(f'Unexpected dtype for {name}: {entry["dtype"]}')
        offset = 8 + metadata_size + entry['data_offsets'][0]
        values = np.memmap(source, dtype='<u2', mode='r', offset=offset, shape=tuple(entry['shape']))
        weights[name] = (values.astype(np.uint32) << 16).view(np.float32)
    return weights


def write_word_table(weights: np.ndarray, target: Path):
    import numpy as np

    peak = np.max(np.abs(weights), axis=1)
    scales = np.where(peak == 0, np.float32(1), peak / np.float32(127))
    scales.astype('<f4').tofile(target / 'word-scales.f32')
    with (target / 'word-embeddings.i8').open('wb') as handle:
        for start in range(0, len(weights), 4096):
            batch = weights[start:start + 4096] / scales[start:start + 4096, None]
            np.rint(batch).astype(np.int8).tofile(handle)


def write_tokenizer(source: Path, target: Path):
    import numpy as np

    tokenizer = json.loads(source.read_text())
    model = tokenizer['model']
    vocabulary = model['vocab']
    special = tokenizer['post_processor']['special_tokens']
    compact = {
        'bos': special['<bos>']['ids'][0],
        'eos': special['<eos>']['ids'][0],
        'added': [{key: token[key] for key in ('content', 'id', 'lstrip')} for token in tokenizer['added_tokens']],
        'bytes': [vocabulary.get(f'<0x{byte:02X}>') for byte in range(256)],
        'chars': sorted((ord(text), index) for text, index in vocabulary.items() if len(text) == 1),
    }
    (target / 'tokenizer-compact.json').write_bytes(json_bytes(compact))
    merges = sorted(
        (vocabulary[left], vocabulary[right], rank, vocabulary[left + right])
        for rank, (left, right) in enumerate(model['merges'])
    )
    np.asarray(merges, dtype='<u4').tofile(target / 'tokenizer-merges.u32')


def embedding_program(weights: dict, config: dict, length: int):
    import coremltools as ct
    import numpy as np
    from coremltools.converters.mil import Builder as mb
    from coremltools.converters.mil.mil import types
    dimensions, heads = config['hidden_size'], config['num_attention_heads']
    head_size = dimensions // heads
    epsilon = np.float32(config['layer_norm_eps'])
    positions = np.arange(length)
    outside_window = np.abs(positions[:, None] - positions) > config['local_attention'] // 2

    def norm(value, key):
        return mb.layer_norm(x=value, axes=[-1], gamma=weights[key + '.weight'], epsilon=epsilon)

    def project(value, key):
        return mb.linear(x=value, weight=weights[key + '.weight'])

    def rotation(theta):
        increments = theta ** (-np.arange(0, head_size, 2, dtype=np.float32) / head_size)
        angles = np.outer(positions, increments).astype(np.float32)
        angles = np.tile(angles, (1, 2))
        return np.cos(angles), np.sin(angles)

    global_rotation = rotation(config['global_rope_theta'])
    local_rotation = rotation(config['local_rope_theta'])

    def rotate(vector, cosine, sine):
        lower, upper = mb.split(x=vector, num_splits=2, axis=-1)
        shifted = mb.concat(values=[mb.mul(x=upper, y=np.float32(-1)), lower], axis=-1)
        return mb.add(x=mb.mul(x=vector, y=cosine), y=mb.mul(x=shifted, y=sine))

    @mb.program(input_specs=[
        mb.TensorSpec(shape=(1, length), dtype=types.fp32),
        mb.TensorSpec(shape=(1, length, dimensions), dtype=types.fp32),
    ], opset_version=ct.target.macOS15)
    def program(attention_mask, word_embeddings):
        hidden = norm(word_embeddings, 'embeddings.norm')
        padding = mb.mul(x=mb.sub(x=np.float32(1), y=attention_mask), y=np.float32(-10000))
        global_mask = mb.reshape(x=padding, shape=[1, 1, length])
        local_mask = mb.add(x=global_mask, y=np.where(outside_window, np.float32(-10000), np.float32(0)))
        for layer in range(config['num_hidden_layers']):
            prefix = f'layers.{layer}'
            is_global = layer % config['global_attn_every_n_layers'] == 0
            mask, rotary = (global_mask, global_rotation) if is_global else (local_mask, local_rotation)
            projected = project(norm(hidden, prefix + '.attn_norm') if layer else hidden, prefix + '.attn.Wqkv')
            projected = mb.reshape(x=projected, shape=[length, 3, heads, head_size])
            projected = mb.transpose(x=projected, perm=[1, 2, 0, 3])
            query, key, value = [mb.squeeze(x=item, axes=[0]) for item in mb.split(x=projected, num_splits=3, axis=0)]
            logits = mb.matmul(x=rotate(query, *rotary), y=rotate(key, *rotary), transpose_y=True)
            logits = mb.add(x=mb.mul(x=logits, y=np.float32(head_size ** -0.5)), y=mask)
            attended = mb.matmul(x=mb.softmax(x=logits, axis=-1), y=value)
            attended = mb.reshape(x=mb.transpose(x=attended, perm=[1, 0, 2]), shape=[1, length, dimensions])
            hidden = mb.add(x=hidden, y=project(attended, prefix + '.attn.Wo'))
            feed = project(norm(hidden, prefix + '.mlp_norm'), prefix + '.mlp.Wi')
            activated, gate = mb.split(x=feed, num_splits=2, axis=-1)
            hidden = mb.add(x=hidden, y=project(mb.mul(x=mb.gelu(x=activated), y=gate), prefix + '.mlp.Wo'))
        mask_column = mb.expand_dims(x=attention_mask, axes=[-1])
        pooled_sum = mb.reduce_sum(x=mb.mul(x=norm(hidden, 'final_norm'), y=mask_column), axes=[1])
        count = mb.maximum(x=mb.reduce_sum(x=attention_mask, axes=[1], keep_dims=True), y=np.float32(1))
        return mb.real_div(x=pooled_sum, y=count, name='sentence_embedding')

    return program


def compile_graphs(weights: dict, config: dict, output: Path):
    import coremltools as ct
    with tempfile.TemporaryDirectory(dir=output.parent, prefix='.compile-memory-') as scratch:
        for length in LENGTHS:
            model = ct.convert(embedding_program(weights, config, length), convert_to='mlprogram',
                               minimum_deployment_target=ct.target.macOS15, compute_precision=ct.precision.FLOAT32,
                               skip_model_load=True)
            package = Path(scratch) / f'model-{length}.mlpackage'
            model.save(str(package))
            subprocess.run(['xcrun', 'coremlcompiler', 'compile', str(package), str(output)], check=True)


def build_model(publisher_cache: Path, output: Path, router_artifact: Path | None = None,
                compiled_model: Path | None = None):
    acquire(publisher_cache)
    config = json.loads((publisher_cache / 'config.json').read_text())
    weights = read_weights(publisher_cache / 'model.safetensors')
    output.mkdir()
    write_word_table(weights.pop('embeddings.tok_embeddings.weight'), output)
    write_tokenizer(publisher_cache / 'tokenizer.json', output)
    if compiled_model is not None:
        # Core ML stamps the conversion day and orders graph metadata differently
        # on every run, and the model key hashes every compiled file. Reusing the
        # released graphs keeps the key, so nobody's index is rebuilt.
        for length in LENGTHS:
            source = compiled_model / f'model-{length}.mlmodelc'
            if not source.is_dir():
                raise ValueError(f'Compiled model is missing: {source}')
            shutil.copytree(source, output / source.name)
    else:
        compile_graphs(weights, config, output)
    shutil.copyfile(Path(__file__).with_name('Bekko-LICENSE.txt'), output / 'NOTICE.txt')
    if router_artifact is not None:
        for name in ('intent-router-64.mlmodelc', 'router-vocab.txt', 'ROUTER-LICENSE.txt'):
            source = router_artifact / name
            target = output / name
            if source.is_dir():
                shutil.copytree(source, target)
            elif source.is_file():
                shutil.copyfile(source, target)
            else:
                raise ValueError(f'Router artifact is missing: {source}')
