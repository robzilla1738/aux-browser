/* See THIRD_PARTY.md for applicable source credits. */
import './markup.css';
import {MoveUpRight, PenLine, Redo2, Square, Type, Undo2} from 'lucide-react';
import {useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode} from 'react';
import {Dialog, moveBetweenRadios} from '../../../settings/kit/Kit.tsx';
import {Keycaps} from '../../../kit/Keycaps.tsx';
import {chordKeys} from '../../../kit/shortcut.ts';
import {useTooltip} from '../../../kit/Tooltip.tsx';
import {t} from '../../../strings/t.ts';
import {added, canRedo, canUndo, cleared, draw, EMPTY, fitted, markedUpName, marksOf, redone, savedScale, TOOL_KEYS, TOOLS, undone, type History, type Mark, type Point, type Tool} from './markup.ts';

/** The accent marks are drawn in, then the two inks for a picture it doesn't show on. */
const COLORS = [
  {value: '#ff3b30', name: () => t('Red')},
  {value: '#111111', name: () => t('Black')},
  {value: '#ffffff', name: () => t('White')},
];
const TOOL_LOOKS: Record<Tool, {icon: typeof PenLine; name: () => string; key: string}> = {
  pen: {icon: PenLine, name: () => t('Pen'), key: 'P'},
  arrow: {icon: MoveUpRight, name: () => t('Arrow'), key: 'A'},
  rectangle: {icon: Square, name: () => t('Rectangle'), key: 'R'},
  text: {icon: Type, name: () => t('Text'), key: 'T'},
};
/** A line's width and a text's size as they look on screen, whatever size the picture is shown at. */
const LINE_WIDTH = 4, TEXT_SIZE = 18;

type Loaded = {image: HTMLImageElement; width: number; height: number};
type Writing = {at: Point; text: string};

/** A control with its name and keys in the shared tooltip. */
function Tipped({tip, children}: {tip: ReactNode; children(trigger: ReturnType<typeof useTooltip>['trigger']): ReactNode}) {
  const tooltip = useTooltip(tip);
  return (
    <>
      {children(tooltip.trigger)}
      {tooltip.tip}
    </>
  );
}

export function MarkupEditor({picture, name, onCancel, onDone}: {picture: string; name: string; onCancel(): void; onDone(marked: {name: string; data: string} | undefined): void}) {
  const [loaded, setLoaded] = useState<Loaded | 'failed'>();
  const [tool, setTool] = useState<Tool>('pen');
  const [color, setColor] = useState(COLORS[0]!.value);
  const [history, setHistory] = useState<History>(EMPTY);
  // The mark being drawn: kept as the pointer moves, so every event adds to the latest, and shown as it grows.
  const [drawing, showDrawing] = useState<Mark>();
  const stroke = useRef<Mark>(undefined);
  const setDrawing = (mark: Mark | undefined) => showDrawing((stroke.current = mark));
  const [writing, setWriting] = useState<Writing>();
  const [shown, setShown] = useState({width: 0, height: 0});
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textField = useRef<HTMLInputElement>(null);
  const marks = marksOf(history);

  useEffect(() => {
    const image = new Image();
    let current = true;
    image.src = picture;
    void image.decode().then(() => current && setLoaded({image, width: image.naturalWidth, height: image.naturalHeight}), () => current && setLoaded('failed'));
    return () => void (current = false);
  }, [picture]);

  // The picture is shown as large as the stage allows, and follows it as the window changes.
  useLayoutEffect(() => {
    const box = stage.current;
    if (!box || !loaded || loaded === 'failed') return;
    const measure = () => setShown(fitted(loaded, {width: box.clientWidth, height: box.clientHeight}));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [loaded]);

  const ready = loaded && loaded !== 'failed' && shown.width ? loaded : undefined;
  const scale = ready ? savedScale(ready, shown.width, window.devicePixelRatio || 1) : 1;
  /** Screen pixels to the picture's. */
  const perShown = ready ? ready.width / shown.width : 1;

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!ready || !element || !context) return;
    draw(context, ready.image, ready, drawing ? [...marks, drawing] : marks, scale, getComputedStyle(element).fontFamily);
  }, [ready, marks, drawing, scale]);

  useEffect(() => void textField.current?.focus(), [writing?.at]);

  const pointOf = (event: {clientX: number; clientY: number}): Point => {
    const rect = canvas.current!.getBoundingClientRect();
    return [(event.clientX - rect.left) * perShown, (event.clientY - rect.top) * perShown];
  };
  // The text being written, as the last key left it: its field's blur and the next press both end it, and only one may.
  const written = useRef<Writing>(undefined);
  written.current = writing;
  const textMark = (each: Writing): Mark => ({tool: 'text', color, size: TEXT_SIZE * perShown, at: each.at, text: each.text});
  const commitWriting = () => {
    const each = written.current;
    written.current = undefined;
    if (each?.text.trim()) setHistory(current => added(current, textMark(each)));
    setWriting(undefined);
  };
  const press = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!ready || event.button !== 0) return;
    const at = pointOf(event);
    if (tool === 'text') {
      event.preventDefault();
      commitWriting();
      return setWriting({at, text: ''});
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const width = LINE_WIDTH * perShown;
    setDrawing(tool === 'pen' ? {tool, color, width, points: [at]} : {tool, color, width, from: at, to: at});
  };
  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    const drawing = stroke.current;
    if (!drawing) return;
    if (drawing.tool === 'pen') {
      // Every point the pointer passed through since the last frame, for a smooth line on a trackpad or a pen.
      const coalesced = event.nativeEvent.getCoalescedEvents?.() ?? [];
      const passed = (coalesced.length ? coalesced : [event.nativeEvent]).map(pointOf);
      setDrawing({...drawing, points: [...drawing.points, ...passed]});
    } else if (drawing.tool !== 'text') setDrawing({...drawing, to: pointOf(event)});
  };
  const release = () => {
    const drawing = stroke.current;
    if (!drawing) return;
    const isMark = drawing.tool === 'pen' || (drawing.tool !== 'text' && Math.hypot(drawing.to[0] - drawing.from[0], drawing.to[1] - drawing.from[1]) > 2 * perShown);
    if (isMark) setHistory(current => added(current, drawing));
    setDrawing(undefined);
  };

  const done = () => {
    const pending = written.current?.text.trim() ? written.current : undefined;
    commitWriting();
    const element = canvas.current;
    if (!ready || !element || (!marks.length && !pending)) return onDone(undefined);
    // Drawn once more with any text still being written, then saved as it shows.
    const final = pending ? [...marks, textMark(pending)] : marks;
    draw(element.getContext('2d')!, ready.image, ready, final, scale, getComputedStyle(element).fontFamily);
    onDone({name: markedUpName(name), data: element.toDataURL('image/png').slice('data:image/png;base64,'.length)});
  };

  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target === textField.current || event.nativeEvent.isComposing) return;
    const command = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (command && key === 'z') setHistory(event.shiftKey ? redone : undone);
    else if (command && key === 'y') setHistory(redone);
    else if (command && key === 'enter') done();
    else if (!command && !event.altKey && TOOL_KEYS[key]) setTool(TOOL_KEYS[key]);
    else return;
    event.preventDefault();
  };

  return (
    <Dialog
      title={t('Mark up')}
      isOpen
      width={960}
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="kit-button kit-button--secondary" onClick={onCancel}>
            {t('Cancel')}
          </button>
          <button type="button" className="kit-button kit-button--default" disabled={!ready} onClick={done}>
            {t('Done')}
          </button>
        </>
      }
    >
      {/* The dialog opens with the focus here, so the tools' keys work at once and no tooltip covers the title. */}
      <div className="markup" tabIndex={-1} data-autofocus onKeyDown={keys}>
        <div className="markup__tools">
          <div role="radiogroup" aria-label={t('Tool')} className="markup__group" onKeyDown={event => moveBetweenRadios(event, TOOLS, tool, setTool)}>
            {TOOLS.map(each => {
              const look = TOOL_LOOKS[each], Icon = look.icon;
              return (
                <Tipped key={each} tip={<>{look.name()}<Keycaps keys={chordKeys(look.key)} hasTip={false} /></>}>
                  {trigger => (
                    <button type="button" role="radio" aria-checked={tool === each} aria-label={look.name()} tabIndex={tool === each ? 0 : -1} className="kit-button kit-button--ghost kit-button--icon-sm markup__tool" onClick={() => setTool(each)} {...trigger}>
                      <Icon size={16} strokeWidth={1.75} aria-hidden />
                    </button>
                  )}
                </Tipped>
              );
            })}
          </div>
          <div role="radiogroup" aria-label={t('Color')} className="markup__group" onKeyDown={event => moveBetweenRadios(event, COLORS.map(each => each.value), color, setColor)}>
            {COLORS.map(each => (
              <button key={each.value} type="button" role="radio" aria-checked={color === each.value} aria-label={each.name()} title={each.name()} tabIndex={color === each.value ? 0 : -1} className="markup__swatch" onClick={() => setColor(each.value)}>
                <span style={{background: each.value}} />
              </button>
            ))}
          </div>
          <div className="markup__group markup__history">
            <Tipped tip={<>{t('Undo')}<Keycaps keys={chordKeys('Command+Z')} hasTip={false} /></>}>
              {trigger => (
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Undo')} disabled={!canUndo(history)} onClick={() => setHistory(undone)} {...trigger}>
                  <Undo2 size={16} strokeWidth={1.75} aria-hidden />
                </button>
              )}
            </Tipped>
            <Tipped tip={<>{t('Redo')}<Keycaps keys={chordKeys('Shift+Command+Z')} hasTip={false} /></>}>
              {trigger => (
                <button type="button" className="kit-button kit-button--ghost kit-button--icon-sm" aria-label={t('Redo')} disabled={!canRedo(history)} onClick={() => setHistory(redone)} {...trigger}>
                  <Redo2 size={16} strokeWidth={1.75} aria-hidden />
                </button>
              )}
            </Tipped>
            <button type="button" className="kit-button kit-button--ghost kit-button--sm" disabled={!marks.length} onClick={() => setHistory(cleared)}>
              {t('Clear')}
            </button>
          </div>
        </div>
        <div ref={stage} className="markup__stage">
          {loaded === 'failed' ? (
            <p className="markup__failed" role="alert">{t('Couldn’t open this picture.')}</p>
          ) : ready ? (
            <div className="markup__picture" style={{width: shown.width, height: shown.height}}>
              <canvas
                ref={canvas}
                role="img"
                aria-label={name}
                width={ready.width * scale}
                height={ready.height * scale}
                data-tool={tool}
                onPointerDown={press}
                onPointerMove={move}
                onPointerUp={release}
                onPointerCancel={release}
              />
              {writing ? (
                <input
                  ref={textField}
                  className="markup__text"
                  aria-label={t('Text')}
                  value={writing.text}
                  style={{left: writing.at[0] / perShown, top: writing.at[1] / perShown, color, fontSize: TEXT_SIZE}}
                  onChange={event => setWriting({...writing, text: event.target.value})}
                  onBlur={commitWriting}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) return event.preventDefault(), commitWriting();
                    // Escape drops the text being written; the dialog stays open.
                    if (event.key === 'Escape') return event.preventDefault(), event.stopPropagation(), setWriting(undefined);
                  }}
                />
              ) : null}
            </div>
          ) : (
            <span className="kit-skeleton markup__loading" aria-label={t('Loading')} role="status" />
          )}
        </div>
      </div>
    </Dialog>
  );
}
