// Clean Markdown export & timestamped video URL helpers for Silent Audio Brain.
import {
  formatClockMs,
  formatMediaSeconds,
  type AudioBrainSessionDetail,
} from './types.ts';

/** Builds a clean video URL that opens directly at `seconds` for YouTube, Loom, Vimeo, Twitch, and generic pages. */
export function formatTimestampUrl(rawUrl: string, seconds: number | null | undefined): string {
  if (!rawUrl || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return rawUrl;
  }
  const whole = Math.max(0, Math.floor(seconds));
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return rawUrl;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtu.be' || host === 'loom.com') {
    parsed.searchParams.set('t', String(whole));
    return parsed.toString();
  }
  if (host === 'vimeo.com' || host.endsWith('.vimeo.com')) {
    parsed.hash = `t=${whole}s`;
    return parsed.toString();
  }
  if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) {
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = whole % 60;
    parsed.searchParams.set('t', `${h}h${m}m${s}s`);
    return parsed.toString();
  }
  parsed.hash = `t=${whole}`;
  return parsed.toString();
}

function isoDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** Formats the structured post-call summary & user notes as clean, paste-ready Markdown. */
export function formatSummaryMarkdown(detail: AudioBrainSessionDetail): string {
  const lines: string[] = [];
  lines.push(`# ${detail.title}`);
  const meta: string[] = [
    isoDate(detail.startedAt),
    formatClockMs(detail.durationMs),
    detail.spaceName ? `Space: ${detail.spaceName}` : '',
    detail.attendees.length ? `Attendees: ${detail.attendees.join(', ')}` : '',
  ].filter(Boolean);
  if (meta.length) lines.push(`_${meta.join(' · ')}_`);
  lines.push('');

  if (detail.summary?.overview) {
    lines.push('## Summary', '', detail.summary.overview.trim(), '');
  }

  if (detail.summary?.decisions.length) {
    lines.push('## Key Decisions', '');
    for (const decision of detail.summary.decisions) {
      lines.push(`- ${decision}`);
    }
    lines.push('');
  }

  if (detail.summary?.actionItems.length) {
    lines.push('## Action Items', '');
    for (const item of detail.summary.actionItems) {
      const suffix = [
        item.owner ? `@${item.owner}` : '',
        item.due ? `due ${item.due}` : '',
      ].filter(Boolean).join(' · ');
      lines.push(`- [ ] ${item.text}${suffix ? ` (${suffix})` : ''}`);
    }
    lines.push('');
  }

  if (detail.summary?.openQuestions.length) {
    lines.push('## Open Questions', '');
    for (const question of detail.summary.openQuestions) {
      lines.push(`- ${question}`);
    }
    lines.push('');
  }

  if (detail.bookmarks.length) {
    lines.push('## Key Moments', '');
    for (const mark of detail.bookmarks) {
      const stamp = formatMediaSeconds(mark.mediaTimeSec, mark.elapsedMs);
      const quote = mark.excerpt ? ` — ${mark.excerpt}` : '';
      lines.push(`- **[${stamp}]** ${mark.label}${quote}`);
    }
    lines.push('');
  }

  if (detail.notesMarkdown.trim()) {
    lines.push('## Notes', '', detail.notesMarkdown.trim(), '');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/** Formats the full timestamped transcript (with optional summary and notes) as Markdown. */
export function formatTranscriptMarkdown(detail: AudioBrainSessionDetail, includeSummary = true): string {
  const sections: string[] = [];
  if (includeSummary) {
    sections.push(formatSummaryMarkdown(detail).trimEnd());
  } else {
    sections.push(`# ${detail.title}`);
  }

  const lines: string[] = ['## Transcript', ''];
  const bookmarkedSegments = new Set(detail.bookmarks.map(b => b.segmentId).filter(Boolean));
  for (const seg of detail.segments) {
    const stamp = formatMediaSeconds(seg.mediaTimeSec, seg.elapsedMs);
    const star = bookmarkedSegments.has(seg.id) ? ' ★' : '';
    lines.push(`**[${stamp}] ${seg.speaker}${star}:** ${seg.text}`);
  }
  if (!detail.segments.length) {
    lines.push('_No transcript segments recorded._');
  }
  sections.push(lines.join('\n'));
  return `${sections.join('\n\n').trimEnd()}\n`;
}

/** Builds a safe filename stem for `.md` export. */
export function exportFilename(title: string, startedAt: number): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 64) || 'recording';
  return `${isoDate(startedAt)}-${slug}.md`;
}
