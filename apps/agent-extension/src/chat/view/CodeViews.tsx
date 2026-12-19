import {useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties} from 'react';
import {t} from '../../strings/t.ts';
import {ansiSpans, hasTerminalCodes} from './ansi.ts';
import {FileActionsContext, nameOf} from './changed-files.ts';
import {codeLanguage, codeTokens} from './code-highlighter.ts';
import {CopyButton} from './CopyButton.tsx';
import {diffFiles, type DiffFile, type DiffLine} from './diff.ts';
import {normalFind} from './find.ts';
import {formattedOutput, structuredOutput, visibleOutput} from './step-presentation.ts';
import {cutOutput} from './words.ts';
import {fromHome, splitPath} from './path-label.ts';

type Token = {content: string; color?: string; htmlStyle?: Record<string, string>};

/** Each line of code as tokens in both themes once its language's grammar is loaded; undefined until then, for a
 * language Aux doesn't colour, or for code past the colouring cap. */
function useLineTokens(lines: readonly string[], language: string): Token[][] | undefined {
  const [ready, setReady] = useState(0);
  const code = lines.join('\n');
  return useMemo(() => (codeTokens(code, language, () => setReady(count => count + 1)) as {tokens?: Token[][]} | undefined)?.tokens, [code, language, ready]);
}

const tokenStyle = ({color, htmlStyle}: Token): CSSProperties => ({'--sdm-c': htmlStyle?.color ?? color, '--shiki-dark': htmlStyle?.['--shiki-dark']}) as CSSProperties;

/** A line's text, in its tokens' colours when it has them. */
function Line({text, tokens}: {text: string; tokens: Token[] | undefined}) {
  if (!tokens || tokens.map(token => token.content).join('') !== text) return <>{text || ' '}</>;
  return <>{tokens.length ? tokens.map((token, index) => <span key={index} className="chat-token" style={tokenStyle(token)}>{token.content}</span>) : ' '}</>;
}

/** The language a file is coloured in, from its name. */
const languageOf = (path: string): string => {
  const name = nameOf(path).toLowerCase(), extension = name.includes('.') ? name.split('.').at(-1)! : name;
  return codeLanguage(extension) === 'text' ? codeLanguage(name) : extension;
};

/** File content stays literal; past the colouring cap (code-highlighter.ts) it is plain. */
export function SourcePreview({text, path, wrap}: {text: string; path: string; wrap: boolean}) {
  const lines = useMemo(() => text.split('\n'), [text]);
  const tokens = useLineTokens(lines, languageOf(path));
  return <pre className="app-preview__source" data-wrap={wrap || undefined}><code>{tokens ? lines.map((line, index) => (
    <span key={index}>{index > 0 && '\n'}{line && <Line text={line} tokens={tokens[index]} />}</span>
  )) : text}</code></pre>;
}

/** One file's lines, each side coloured on its own so a removed line reads in the grammar of the file it left. */
function FileLines({file}: {file: DiffFile}) {
  const language = languageOf(file.path);
  const sides = useMemo(() => {
    const before: string[] = [], after: string[] = [], at: [number | undefined, number | undefined][] = [];
    for (const line of file.lines) {
      if (line.kind === 'gap') at.push([undefined, undefined]);
      else at.push([line.kind === 'added' ? undefined : before.push(line.text) - 1, line.kind === 'removed' ? undefined : after.push(line.text) - 1]);
    }
    return {before, after, at};
  }, [file]);
  const beforeTokens = useLineTokens(sides.before, language), afterTokens = useLineTokens(sides.after, language);
  // A new file is all added: drawn as plain code, numbered from its first line, without a mark or fill on every line.
  const isNew = file.lines.every(line => line.kind === 'added');
  const numberOf = (line: DiffLine, index: number) => (line.kind === 'gap' ? undefined : (line.line ?? (isNew ? index + 1 : undefined)));
  const numbers = file.lines.map(numberOf);
  const width = String(Math.max(0, ...numbers.map(number => number ?? 0))).length;
  const numbered = numbers.some(number => number !== undefined);
  return (
    <pre className="chat-diff__lines" data-new={isNew || undefined}>
      {file.lines.map((line: DiffLine, index) => {
        if (line.kind === 'gap') return <span key={index} className="chat-diff__line" data-change="gap">{line.text || ' '}</span>;
        const [old, now] = sides.at[index]!;
        const tokens = line.kind === 'removed' ? beforeTokens?.[old!] : afterTokens?.[now!];
        return (
          <span key={index} className="chat-diff__line" data-change={line.kind === 'context' || isNew ? undefined : line.kind}>
            {numbered ? <span className="chat-diff__number" style={{minWidth: `${width}ch`}} aria-hidden>{numbers[index] ?? ''}</span> : null}
            {isNew ? null : <span className="chat-diff__mark" aria-hidden>{line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}</span>}
            <Line text={line.text} tokens={tokens} />
          </span>
        );
      })}
    </pre>
  );
}

/** A file's name, opening it where the page can, at `location` (the page's checks decide what it may open). */
function FileName({path, location}: {path: string; location: string}) {
  const files = useContext(FileActionsContext);
  // Its folder muted and cut from its start, then its name, as a tool row names a file (PathLabel).
  const {folder, name} = splitPath(fromHome(path));
  const words = (
    <>
      {folder ? <span className="chat-diff__folder">{`\u202A${folder}\u202C`}</span> : null}
      <span className="chat-diff__file">{name}</span>
    </>
  );
  return files ? (
    <button type="button" className="chat-diff__name" title={location} onClick={() => files.open(location)}>
      {words}
    </button>
  ) : (
    <span className="chat-diff__name" title={location}>
      {words}
    </span>
  );
}

/** A change as a card per file: its name (opening it where `locate` finds it), the lines added and removed, Copy, and its
 * lines numbered, marked and coloured, scrolling sideways. */
export function DiffView({diff, path, locate = file => file}: {diff: string; path: string; locate?: (file: string) => string}) {
  const files = useMemo(() => diffFiles(diff, path), [diff, path]);
  if (!files.length) return null;
  return (
    <>
      {files.map((file, index) => (
        <div key={`${file.path}/${index}`} className="chat-card chat-diff">
          <div className="chat-card__header">
            <FileName path={file.path} location={locate(file.path)} />
            <span className="chat-step__counts">
              <span className="chat-step__added">+{file.added}</span> <span className="chat-step__removed">-{file.removed}</span>
            </span>
            <CopyButton value={files.length > 1 ? file.lines.map(line => (line.kind === 'gap' ? '' : `${line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}${line.text}`)).join('\n') : diff} />
          </div>
          <FileLines file={file} />
        </div>
      ))}
    </>
  );
}

/** Output text as a terminal shows it: its colours, and its last state of a line rewritten in place. */
function TerminalText({text}: {text: string}) {
  const spans = useMemo(() => (hasTerminalCodes(text) ? ansiSpans(text) : undefined), [text]);
  if (!spans) return <>{text}</>;
  return (
    <>
      {spans.map((span, index) => (
        <span key={index} className="chat-ansi" data-tone={span.tone} data-bold={span.bold} data-dim={span.dim} data-italic={span.italic} data-underline={span.underline}>
          {span.text}
        </span>
      ))}
    </>
  );
}

type OutputOptions = {find?: string; isStreaming?: boolean; truncated?: boolean};

/** Keep live output literal as it arrives. Finished JSON results are indented. */
export function OutputView({text, find = '', isStreaming, truncated}: {text: string} & OutputOptions) {
  const [showsAll, setShowsAll] = useState(false);
  const shown = useMemo(() => isStreaming ? text : formattedOutput(text), [text, isStreaming]);
  const cut = cutOutput(shown);
  const reveal = showsAll || (cut.isCut && find !== '' && normalFind(visibleOutput(shown)).includes(find));
  const tail = cut.isCut ? cut.shown.slice(cut.shown.indexOf('\n') + 1) : cut.shown;
  // Output reads from its end: it opens at its bottom and follows it while it grows, unless the reader scrolled up.
  const output = useRef<HTMLPreElement>(null), atBottom = useRef(true);
  useLayoutEffect(() => {
    const node = output.current;
    if (node && atBottom.current) node.scrollTop = node.scrollHeight;
  }, [shown, reveal]);
  const scrolled = () => {
    const node = output.current!;
    atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 4;
  };
  return (
    <>
      <pre ref={output} className="chat-card__output" onScroll={scrolled}>
        <TerminalText text={reveal ? shown : tail} />
      </pre>
      {cut.isCut && !reveal ? (
        <button type="button" className="chat-button" onClick={() => setShowsAll(true)}>
          {truncated ? t('Show more') : t('Show full output')}
        </button>
      ) : null}
      {truncated ? <p className="chat-detail__note chat-card__caption">{t('Showing latest output')}</p> : null}
    </>
  );
}

/** A collection shows this many entries, and the rest a press away. */
const MOST_ENTRIES = 50;
type Data = null | string | number | boolean | Data[] | {[key: string]: Data};
const isCollection = (value: Data): value is Data[] | {[key: string]: Data} => value !== null && typeof value === 'object';
const isPlain = (value: Data) => !isCollection(value);

/** One value: text as it is (its lines kept), a list of plain values as one line, a collection as its entries. */
function DataValue({value, find}: {value: Data; find: string}) {
  if (value === null || value === '') return <span className="chat-data__none">{value === null ? t('None') : t('Empty')}</span>;
  if (!isCollection(value)) return <span className="chat-data__text">{String(value)}</span>;
  if (Array.isArray(value)) {
    if (!value.length) return <span className="chat-data__none">{t('None')}</span>;
    if (value.every(isPlain)) return <span className="chat-data__text">{value.map(item => (item === null ? t('None') : String(item))).join(', ')}</span>;
    return <DataEntries entries={value.map((item, index) => [String(index), item] as const)} isList find={find} />;
  }
  const entries = Object.entries(value);
  return entries.length ? <DataEntries entries={entries} isList={false} find={find} /> : <span className="chat-data__none">{t('Empty')}</span>;
}

/** A collection's entries: each name muted beside its value, a collection under its name; a list's items one under the
 * other. Past MOST_ENTRIES, the rest wait for Show more, unless Find is looking. */
function DataEntries({entries, isList, find}: {entries: readonly (readonly [string, Data])[]; isList: boolean; find: string}) {
  const [showsAll, setShowsAll] = useState(false);
  const shown = showsAll || find ? entries : entries.slice(0, MOST_ENTRIES);
  return (
    <div className="chat-data" data-list={isList || undefined}>
      {shown.map(([name, value]) => (
        <div key={name} className="chat-data__entry" data-nested={isCollection(value) && !(Array.isArray(value) && value.every(isPlain)) || undefined}>
          {isList ? null : <span className="chat-data__name">{name}</span>}
          <DataValue value={value} find={find} />
        </div>
      ))}
      {entries.length > shown.length ? (
        <button type="button" className="chat-button" onClick={() => setShowsAll(true)}>
          {t('Show {1} more', entries.length - shown.length)}
        </button>
      ) : null}
    </div>
  );
}

/** A tool's result, read as a person would: JSON laid out as names and values (the wrappers around it left out), any
 * other text as its output. */
export function ResultView({text, find = ''}: {text: string; find?: string}) {
  const value = useMemo(() => structuredOutput(text) as Data | undefined, [text]);
  if (value === undefined) return <OutputView text={text} find={find} />;
  return (
    <div className="chat-card__output chat-card__output--data">
      <DataValue value={value} find={find} />
    </div>
  );
}

/** A command and what it printed, in one card: the command coloured as shell, Copy, then its output. */
export function CommandView({command, output, isError = false, ...options}: {command: string; output: string; isError?: boolean} & OutputOptions) {
  const lines = useMemo(() => command.split('\n'), [command]);
  const tokens = useLineTokens(lines, 'shellscript');
  return (
    <div className="chat-card chat-command" data-error={isError || undefined}>
      <div className="chat-command__head">
        <pre className="chat-command__line">
          {lines.map((line, index) => (
            <span key={index} className="chat-command__text">
              <Line text={line} tokens={tokens?.[index]} />
            </span>
          ))}
        </pre>
        <CopyButton value={command} />
      </div>
      {output || options.truncated ? <OutputView text={output} {...options} /> : null}
    </div>
  );
}
