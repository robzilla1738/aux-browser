// Zoomable Mermaid SVG diagram island matching Aux's calm code-block chrome and Light/Dark/Space tokens.
import {Check, Code2, Copy, RotateCcw, ZoomIn, ZoomOut} from 'lucide-react';
import {memo, useEffect, useId, useRef, useState, type CSSProperties} from 'react';
import {t} from '../../strings/t.ts';
import {copyText} from './CopyButton.tsx';
import {AUX_MERMAID_THEME_VARS, renderMermaidSvg, type MermaidRenderOutcome} from './markdown-mermaid.ts';

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const ZOOM_STEP = 0.25;

export const MarkdownMermaid = memo(function MarkdownMermaid({
  source,
  isStreaming = false,
}: {
  source: string;
  isStreaming?: boolean;
}) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [outcome, setOutcome] = useState<MermaidRenderOutcome>();
  const [lastValidSvg, setLastValidSvg] = useState<string>();
  const [showSource, setShowSource] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    const delay = isStreaming ? 180 : 0;
    const timer = setTimeout(() => {
      void renderMermaidSvg(source, `aux-mmd-${reactId}-`).then(result => {
        if (!active) return;
        setOutcome(result);
        if (result.ok) setLastValidSvg(result.svg);
      });
    }, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [source, isStreaming, reactId]);

  const svgMarkup = outcome?.ok ? outcome.svg : isStreaming ? lastValidSvg : undefined;
  const failed = !isStreaming && outcome && !outcome.ok;

  const copySource = () => {
    void copyText(source).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    }, () => {});
  };

  const adjustZoom = (delta: number) => setZoom(current => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round((current + delta) * 100) / 100)));

  return (
    <figure className="chat-mermaid" style={AUX_MERMAID_THEME_VARS as CSSProperties} aria-label={t('Mermaid diagram')}>
      <div className="chat-mermaid__bar">
        <span className="chat-mermaid__kind">{outcome?.ok ? outcome.type : 'mermaid'}</span>
        <div className="chat-mermaid__actions">
          {!showSource && svgMarkup ? (
            <>
              <button
                type="button"
                className="chat-mermaid__btn"
                aria-label={t('Zoom out')}
                title={t('Zoom out')}
                disabled={zoom <= MIN_ZOOM}
                onClick={() => adjustZoom(-ZOOM_STEP)}
              >
                <ZoomOut size={14} strokeWidth={1.75} aria-hidden />
              </button>
              <button
                type="button"
                className="chat-mermaid__btn chat-mermaid__zoom"
                aria-label={t('Reset')}
                title={t('Reset')}
                onClick={() => setZoom(1)}
              >
                {`${Math.round(zoom * 100)}%`}
              </button>
              <button
                type="button"
                className="chat-mermaid__btn"
                aria-label={t('Zoom in')}
                title={t('Zoom in')}
                disabled={zoom >= MAX_ZOOM}
                onClick={() => adjustZoom(ZOOM_STEP)}
              >
                <ZoomIn size={14} strokeWidth={1.75} aria-hidden />
              </button>
              {zoom !== 1 ? (
                <button
                  type="button"
                  className="chat-mermaid__btn"
                  aria-label={t('Reset')}
                  title={t('Reset')}
                  onClick={() => setZoom(1)}
                >
                  <RotateCcw size={13} strokeWidth={1.75} aria-hidden />
                </button>
              ) : null}
            </>
          ) : null}
          <button
            type="button"
            className="chat-mermaid__btn"
            aria-label={showSource ? t('Preview') : t('View source')}
            title={showSource ? t('Preview') : t('View source')}
            aria-pressed={showSource}
            onClick={() => setShowSource(value => !value)}
          >
            <Code2 size={14} strokeWidth={1.75} aria-hidden />
          </button>
          <button
            type="button"
            className="chat-mermaid__btn"
            aria-label={copied ? t('Copied') : t('Copy')}
            title={copied ? t('Copied') : t('Copy')}
            onClick={copySource}
          >
            {copied ? <Check size={14} strokeWidth={1.75} aria-hidden /> : <Copy size={14} strokeWidth={1.75} aria-hidden />}
          </button>
        </div>
      </div>

      {showSource || failed ? (
        <pre className="chat-mermaid__source">
          <code>{source}</code>
        </pre>
      ) : svgMarkup ? (
        <div ref={stageRef} className="chat-mermaid__viewport">
          <div
            className="chat-mermaid__canvas"
            style={zoom !== 1 ? {transform: `scale(${zoom})`, transformOrigin: 'top center'} : undefined}
            dangerouslySetInnerHTML={{__html: svgMarkup}}
          />
        </div>
      ) : (
        <div className="chat-mermaid__loading" role="status">
          {t('Loading…')}
        </div>
      )}
    </figure>
  );
});
