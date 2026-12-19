#!/usr/bin/env python3
"""Fine-tune Apache-2.0 google/bert_uncased_L-4_H-256_A-4 on the 6-class intent router dataset,
fit scalar temperature T on validation NLL, and fold 1/T directly into the final linear layer."""

import argparse
import json
import math
import random
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from scipy.optimize import minimize_scalar
from sklearn.metrics import classification_report, f1_score
from torch.utils.data import DataLoader, Dataset
from transformers import AutoModelForSequenceClassification, AutoTokenizer, get_cosine_schedule_with_warmup

ROOT = Path(__file__).resolve().parents[2]
MODEL_NAME = 'google/bert_uncased_L-4_H-256_A-4'
# The publisher's main revision; pinned so the base weights and vocabulary cannot drift.
MODEL_REVISION = '387825ce42dbb39b87911cdf8e383ee3b25184f8'
MAX_LENGTH = 64
INTENT_LABELS = [
    'navigate_local',
    'web_search',
    'ask_aux',
    'ask_page_context',
    'command_or_setting',
    'recall',
]

APACHE_2_NOTICE = """Intent Router Base Model: google/bert_uncased_L-4_H-256_A-4 (BERT-Mini)
Publisher: Google Research (https://huggingface.co/google/bert_uncased_L-4_H-256_A-4)
Revision: 387825ce42dbb39b87911cdf8e383ee3b25184f8
Fine-tuned by Aux on synthetic zero-user-data intent routing pairs and palettized to Core ML.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
"""


def set_seed(seed: int):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)


class IntentDataset(Dataset):
    def __init__(self, jsonl_path: Path, tokenizer):
        texts, labels = [], []
        with jsonl_path.open('r', encoding='utf-8') as f:
            for line in f:
                row = json.loads(line)
                texts.append(row['text'])
                labels.append(int(row['label']))
        encoded = tokenizer(
            texts,
            truncation=True,
            padding='max_length',
            max_length=MAX_LENGTH,
            return_tensors='pt',
        )
        self.input_ids = encoded['input_ids']
        self.attention_mask = encoded['attention_mask']
        self.labels = torch.tensor(labels, dtype=torch.long)

    def __len__(self):
        return len(self.labels)

    def __getitem__(self, idx):
        return {
            'input_ids': self.input_ids[idx],
            'attention_mask': self.attention_mask[idx],
            'labels': self.labels[idx],
        }


@torch.no_grad()
def predict_logits(model, loader, device) -> tuple[np.ndarray, np.ndarray]:
    model.eval()
    all_logits, all_labels = [], []
    for batch in loader:
        input_ids = batch['input_ids'].to(device)
        attention_mask = batch['attention_mask'].to(device)
        logits = model(input_ids=input_ids, attention_mask=attention_mask).logits
        all_logits.append(logits.cpu().numpy())
        all_labels.append(batch['labels'].numpy())
    return np.concatenate(all_logits, axis=0), np.concatenate(all_labels, axis=0)


def expected_calibration_error(probs: np.ndarray, labels: np.ndarray, bins: int = 15) -> float:
    confidences = probs.max(axis=1)
    predictions = probs.argmax(axis=1)
    accuracies = (predictions == labels).astype(np.float64)
    ece = 0.0
    edges = np.linspace(0.0, 1.0, bins + 1)
    for lo, hi in zip(edges[:-1], edges[1:]):
        mask = (confidences > lo) & (confidences <= hi) if lo > 0 else (confidences >= lo) & (confidences <= hi)
        if not np.any(mask):
            continue
        ece += (np.sum(mask) / len(labels)) * abs(accuracies[mask].mean() - confidences[mask].mean())
    return float(ece)


def fit_temperature(logits: np.ndarray, labels: np.ndarray) -> tuple[float, float, float, float, float]:
    t_logits = torch.from_numpy(logits).float()
    t_labels = torch.from_numpy(labels).long()
    nll_before = float(F.cross_entropy(t_logits, t_labels).item())
    ece_before = expected_calibration_error(F.softmax(t_logits, dim=-1).numpy(), labels)

    def objective(temp: float) -> float:
        return float(F.cross_entropy(t_logits / temp, t_labels).item())

    result = minimize_scalar(objective, bounds=(0.25, 5.0), method='bounded')
    temperature = float(result.x)
    nll_after = float(F.cross_entropy(t_logits / temperature, t_labels).item())
    ece_after = expected_calibration_error(F.softmax(t_logits / temperature, dim=-1).numpy(), labels)
    return temperature, nll_before, nll_after, ece_before, ece_after


def fake_int4_sym_per_block(weight: torch.Tensor, block_size: int = 128) -> torch.Tensor:
    """STE fake symmetric int4 per-block quantization matching CoreML linear_symmetric int4."""
    orig_shape = weight.shape
    w = weight.reshape(-1, block_size)
    max_abs = w.abs().amax(dim=-1, keepdim=True).clamp(min=1e-8)
    scale = max_abs / 7.0
    q = torch.clamp(torch.round(w / scale), -7.0, 7.0) * scale
    return weight + (q.reshape(orig_shape) - weight).detach()


def fake_int4_asym_per_block(weight: torch.Tensor, block_size: int = 16) -> torch.Tensor:
    """STE fake asymmetric int4 per-block quantization matching CoreML linear int4."""
    orig_shape = weight.shape
    w = weight.reshape(-1, block_size)
    w_min = w.amin(dim=-1, keepdim=True)
    w_max = w.amax(dim=-1, keepdim=True)
    scale = (w_max - w_min).clamp(min=1e-8) / 15.0
    zp = torch.round(-w_min / scale).clamp(0.0, 15.0)
    q = (torch.clamp(torch.round(w / scale) + zp, 0.0, 15.0) - zp) * scale
    return weight + (q.reshape(orig_shape) - weight).detach()


def apply_qat_fake_quant(model: torch.nn.Module):
    """Apply STE fake-int4 quantization matching CoreML export (emb blk128 sym, linear blk16 asym, skip classifier)."""
    originals = {}
    with torch.no_grad():
        for name, param in model.named_parameters():
            if not name.endswith('.weight') or param.numel() < 2048 or 'LayerNorm' in name:
                continue
            if 'word_embeddings' in name and param.shape[-1] % 128 == 0:
                originals[name] = param.data.clone()
                param.data.copy_(fake_int4_sym_per_block(param.data, 128))
            elif param.ndim == 2 and param.shape[-1] % 16 == 0 and 'embeddings' not in name and 'classifier' not in name:
                originals[name] = param.data.clone()
                param.data.copy_(fake_int4_asym_per_block(param.data, 16))
    return originals


def restore_qat_weights(model: torch.nn.Module, originals: dict[str, torch.Tensor]):
    with torch.no_grad():
        for name, param in model.named_parameters():
            if name in originals:
                param.data.copy_(originals[name])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dataset', type=Path, default=ROOT / 'out/launcher-ml/dataset')
    parser.add_argument('--out', type=Path, default=ROOT / 'out/launcher-ml/checkpoint')
    parser.add_argument('--epochs', type=int, default=4)
    parser.add_argument('--batch-size', type=int, default=64)
    parser.add_argument('--lr', type=float, default=6e-5)
    parser.add_argument('--seed', type=int, default=42)
    args = parser.parse_args()

    set_seed(args.seed)
    device = torch.device('mps' if torch.backends.mps.is_available() else 'cpu')
    print(f'Training {MODEL_NAME} on {device}')

    tokenizer = AutoTokenizer.from_pretrained(MODEL_NAME, revision=MODEL_REVISION)
    train_ds = IntentDataset(args.dataset / 'train.jsonl', tokenizer)
    val_ds = IntentDataset(args.dataset / 'val.jsonl', tokenizer)
    train_loader = DataLoader(train_ds, batch_size=args.batch_size, shuffle=True)
    val_loader = DataLoader(val_ds, batch_size=128, shuffle=False)

    model = AutoModelForSequenceClassification.from_pretrained(
        MODEL_NAME,
        revision=MODEL_REVISION,
        num_labels=len(INTENT_LABELS),
        id2label={i: label for i, label in enumerate(INTENT_LABELS)},
        label2id={label: i for i, label in enumerate(INTENT_LABELS)},
    ).to(device)

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)
    total_steps = len(train_loader) * args.epochs
    scheduler = get_cosine_schedule_with_warmup(optimizer, int(total_steps * 0.06), total_steps)

    best_f1 = -1.0
    best_state = None
    history = []

    for epoch in range(1, args.epochs + 1):
        model.train()
        running_loss = 0.0
        for batch in train_loader:
            optimizer.zero_grad(set_to_none=True)
            logits = model(
                input_ids=batch['input_ids'].to(device),
                attention_mask=batch['attention_mask'].to(device),
            ).logits
            loss = F.cross_entropy(logits, batch['labels'].to(device), label_smoothing=0.03)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            scheduler.step()
            running_loss += float(loss.item())

        val_logits, val_labels = predict_logits(model, val_loader, device)
        val_preds = val_logits.argmax(axis=1)
        val_f1 = float(f1_score(val_labels, val_preds, average='macro'))
        avg_loss = running_loss / max(1, len(train_loader))
        history.append({'epoch': epoch, 'trainLoss': round(avg_loss, 5), 'valMacroF1': round(val_f1, 5)})
        print(f'Epoch {epoch}/{args.epochs}: train_loss={avg_loss:.4f} val_macro_f1={val_f1:.4f}')
        if val_f1 > best_f1:
            best_f1 = val_f1
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

    assert best_state is not None
    model.load_state_dict(best_state)
    model.to(device)

    # 1 epoch of STE quantization-aware fine-tuning so int4 CoreML matches PyTorch tightly!
    qat_optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr * 0.25, weight_decay=0.01)
    qat_scheduler = get_cosine_schedule_with_warmup(qat_optimizer, int(len(train_loader) * 0.1), len(train_loader))
    model.train()
    qat_loss = 0.0
    for batch in train_loader:
        qat_optimizer.zero_grad(set_to_none=True)
        originals = apply_qat_fake_quant(model)
        logits = model(
            input_ids=batch['input_ids'].to(device),
            attention_mask=batch['attention_mask'].to(device),
        ).logits
        loss = F.cross_entropy(logits, batch['labels'].to(device), label_smoothing=0.03)
        loss.backward()
        restore_qat_weights(model, originals)
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        qat_optimizer.step()
        qat_scheduler.step()
        qat_loss += float(loss.item())

    # Evaluate and calibrate temperature directly on the quantized weights so CoreML softmax is exact!
    qat_originals = apply_qat_fake_quant(model)
    val_logits, val_labels = predict_logits(model, val_loader, device)
    qat_val_f1 = float(f1_score(val_labels, val_logits.argmax(axis=1), average='macro'))
    print(f'QAT epoch: train_loss={qat_loss / max(1, len(train_loader)):.4f} val_macro_f1={qat_val_f1:.4f}')
    temperature, nll_before, nll_after, ece_before, ece_after = fit_temperature(val_logits, val_labels)
    print(f'Temperature calibration (QAT): T={temperature:.4f} NLL {nll_before:.4f}->{nll_after:.4f} ECE {ece_before:.4f}->{ece_after:.4f}')

    with torch.no_grad():
        model.classifier.weight.div_(temperature)
        model.classifier.bias.div_(temperature)

    # Verify exact mathematical folding parity before saving (keep quantized weights for bit-tight CoreML parity).
    folded_logits, _ = predict_logits(model, val_loader, device)
    expected_probs = F.softmax(torch.from_numpy(val_logits) / temperature, dim=-1).numpy()
    folded_probs = F.softmax(torch.from_numpy(folded_logits), dim=-1).numpy()
    max_prob_diff = float(np.max(np.abs(expected_probs - folded_probs)))
    assert max_prob_diff < 1e-4, f'Temperature folding mismatch: {max_prob_diff}'
    restore_qat_weights(model, qat_originals)
    # Re-apply quantized values so saved checkpoint weights sit exactly on int4 grid points (classifier stays FP32/FP16).
    apply_qat_fake_quant(model)

    args.out.mkdir(parents=True, exist_ok=True)
    model.cpu().save_pretrained(args.out, safe_serialization=True)
    tokenizer.save_pretrained(args.out)

    # Emit exact standalone router-vocab.txt (ordered by token ID 0..vocab_size-1) and ROUTER-LICENSE.txt
    vocab = tokenizer.get_vocab()
    ordered_vocab = [tok for tok, _ in sorted(vocab.items(), key=lambda kv: kv[1])]
    assert len(ordered_vocab) == len(vocab) and ordered_vocab[0] == '[PAD]'
    (args.out / 'router-vocab.txt').write_text('\n'.join(ordered_vocab) + '\n', encoding='utf-8')
    (args.out / 'ROUTER-LICENSE.txt').write_text(APACHE_2_NOTICE, encoding='utf-8')

    report = classification_report(val_labels, folded_logits.argmax(axis=1), target_names=INTENT_LABELS, output_dict=True)
    metrics = {
        'model': MODEL_NAME,
        'revision': MODEL_REVISION,
        'maxLength': MAX_LENGTH,
        'bestValMacroF1': round(best_f1, 5),
        'temperature': round(temperature, 6),
        'valNllBefore': round(nll_before, 5),
        'valNllAfter': round(nll_after, 5),
        'valEceBefore': round(ece_before, 5),
        'valEceAfter': round(ece_after, 5),
        'foldedMaxProbDiff': max_prob_diff,
        'history': history,
        'valClassificationReport': report,
    }
    (args.out / 'metrics.json').write_text(json.dumps(metrics, indent=2) + '\n')
    print('Saved calibrated checkpoint to', args.out)


if __name__ == '__main__':
    main()
