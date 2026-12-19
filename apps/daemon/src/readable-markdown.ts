import TurndownService, {type TurndownOptions} from 'turndown';

const HEADINGS = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
// turndown parses with domino, whose collections are not iterable: every one is read with Array.from.
const isElement = (node: Node | null | undefined): node is Element => !!node && typeof (node as Element).getAttribute === 'function';
const hasClass = (node: Node | null | undefined, name: string) => isElement(node) && !!node.classList?.contains(name);
/** Whether `element`'s nearest table is `table` (cells and rows of nested tables do not count). */
const ownedBy = (element: Element, table: Element) => {
  for (let at = element.parentNode; at; at = at.parentNode) if ((at as Element).nodeName === 'TABLE') return at === table;
  return false;
};

/** The srcset candidate with the largest width descriptor (density descriptors skipped), else `src`. */
export function bestImageSource(node: Element): string {
  const srcset = node.getAttribute('srcset');
  if (srcset) {
    let best = '', bestWidth = 0, parts: string[] = [];
    for (const token of srcset.trim().split(/\s+/)) {
      const width = token.match(/^(\d+)w,?$/);
      if (width) {
        const url = parts.join(' ').replace(/^,\s*/, '');
        if (parts.length && Number(width[1]) > bestWidth && url) {
          bestWidth = Number(width[1]);
          best = url;
        }
        parts = [];
      } else if (/^\d+(?:\.\d+)?x,?$/.test(token)) parts = [];
      else parts.push(token);
    }
    if (best) return best;
  }
  return node.getAttribute('src') || '';
}

/** A maths element's TeX: `data-latex`, else `alttext`, else for `math` its MathML through mathml-to-latex if loaded. */
function latexOf(node: Element, fromMathML?: (mathml: string) => string): string {
  const given = node.getAttribute('data-latex') || node.getAttribute('alttext');
  if (given) return given.trim();
  if (node.nodeName.toLowerCase() === 'math' && fromMathML) {
    try {
      return fromMathML(`<math>${node.innerHTML}</math>`).trim();
    } catch {
      // Conversion failed: nothing.
    }
  }
  return '';
}

/** The spaces an inline `$TeX$` needs: one where the neighbouring character is not white space or `$`. */
function inlineMath(latex: string, before: string, after: string, atStart: boolean, atEnd: boolean) {
  const left = !atStart && before && !/[\s$]/.test(before) ? ' ' : '', right = !atEnd && after && !/[\s$]/.test(after) ? ' ' : '';
  return `${left}$${latex}$${right}`;
}

export interface ConvertOptions {
  turndownOptions?: TurndownOptions;
  /** MathML to TeX (the mathml-to-latex package), when it loads. */
  fromMathML?: (mathml: string) => string;
}

/** HTML as today's reader writes it in Markdown. */
export function readableMarkdown(html: string, {turndownOptions = {}, fromMathML}: ConvertOptions = {}): string {
  const service = new TurndownService({headingStyle: 'atx', hr: '---', bulletListMarker: '-', codeBlockStyle: 'fenced', emDelimiter: '*', preformattedCode: true, ...turndownOptions});
  const convert = (fragment: string) => service.turndown(fragment);

  service.addRule('table', {filter: 'table', replacement(content, node) {
    if (!isElement(node)) return content;
    if (['ltx_equation', 'ltx_eqn_table', 'numblk'].some(name => hasClass(node, name))) {
      return Array.from(node.querySelectorAll('math')).map(math => {
        const latex = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() || math.getAttribute('alttext')?.trim();
        if (!latex) return '';
        return math.closest('.ltx_eqn_inline, .mwe-math-element-inline') ? `$${latex}$` : `\n$$\n${latex}\n$$`;
      }).join('\n\n');
    }
    const ownCells = Array.from(node.querySelectorAll('td, th')).filter(cell => ownedBy(cell, node));
    if (node.querySelector('table') || ownCells.length <= 1) {
      const rows = Array.from(node.querySelectorAll('tr')).filter(row => ownedBy(row, node)), counts = rows.map(row => ownCells.filter(cell => cell.parentNode === row).length);
      if (rows.length && new Set(counts).size === 1 && counts[0]! <= 1) return `\n\n${convert(ownCells.map(cell => cell.outerHTML).join(''))}\n\n`;
    }
    if (Array.from(node.querySelectorAll('td, th')).some(cell => cell.hasAttribute('colspan') || cell.hasAttribute('rowspan'))) {
      const kept = new Set(['src', 'href', 'style', 'align', 'width', 'height', 'rowspan', 'colspan', 'bgcolor', 'scope', 'valign', 'headers']);
      const clean = (element: Element) => {
        for (const attribute of Array.from(element.attributes)) if (!kept.has(attribute.name)) element.removeAttribute(attribute.name);
        for (const child of Array.from(element.childNodes)) if (isElement(child)) clean(child);
      };
      const copy = node.cloneNode(true) as Element;
      clean(copy);
      return `\n\n${copy.outerHTML.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')}\n\n`;
    }
    const rows = Array.from(node.querySelectorAll('tr')).filter(row => ownedBy(row, node)).map(row => `| ${Array.from(row.children).filter(cell => cell.nodeName === 'TD' || cell.nodeName === 'TH')
      .map(cell => convert(cell.outerHTML).replace(/\n/g, ' ').trim().replace(/\|/g, '\\|')).join(' | ')} |`);
    if (!rows.length) return content;
    // One `---` per `|` in the first row's line, less two: an escaped pipe in a header cell adds a column (recorded).
    const separator = `| ${Array(rows[0]!.split('|').length - 2).fill('---').join(' | ')} |`;
    return `\n\n${[rows[0], separator, ...rows.slice(1)].join('\n')}\n\n`;
  }});
  service.remove(['style', 'script']);
  service.keep(['iframe', 'video', 'audio', 'sup', 'sub', 'svg', 'math']);
  service.addRule('button', {filter: 'button', replacement: content => content});
  service.addRule('list', {filter: ['ul', 'ol'], replacement(content, node) {
    const parent = node.parentNode?.nodeName;
    return (parent === 'UL' || parent === 'OL' ? '' : '\n') + content.trim() + '\n';
  }});
  service.addRule('listItem', {filter: 'li', replacement(content, node, options) {
    if (!isElement(node)) return content;
    const checkbox = node.querySelector('input[type="checkbox"]');
    let task = '';
    if (hasClass(node, 'task-list-item') && checkbox) {
      content = content.replace(/<input[^>]*>/, '');
      task = checkbox.hasAttribute('checked') ? '[x] ' : '[ ] ';
    }
    content = content.replace(/\n+$/, '').split('\n').filter(line => line.length > 0).join('\n\t');
    let depth = 0;
    for (let at = node.parentNode; at && isElement(at); at = at.parentNode) {
      if (at.nodeName === 'UL' || at.nodeName === 'OL') depth++;
      else if (at.nodeName !== 'LI') break;
    }
    const parent = node.parentNode as Element | null;
    let prefix = `${'\t'.repeat(Math.max(0, depth - 1))}${options.bulletListMarker as string} `;
    if (parent?.nodeName === 'OL') {
      const start = parent.getAttribute('start'), index = Array.from(parent.children).indexOf(node) + 1;
      prefix = `${'\t'.repeat(depth - 1)}${start ? Number(start) + index - 1 : index}. `;
    }
    return prefix + task + content.trim() + (node.nextSibling && !/\n$/.test(content) ? '\n' : '');
  }});
  service.addRule('figure', {filter: 'figure', replacement(content, node) {
    if (!isElement(node)) return content;
    const image = node.querySelector('img'), caption = node.querySelector('figcaption');
    if (!image) return content;
    const outsideCaption = Array.from(node.querySelectorAll('p')).some(paragraph => {
      for (let at = paragraph.parentNode; at && at !== node; at = at.parentNode) if (at.nodeName === 'FIGCAPTION') return false;
      return true;
    });
    if (outsideCaption) return content;
    let text = '';
    if (caption) {
      const tag = caption.querySelector('.ltx_tag_figure')?.textContent?.trim() ?? '', owner = node.ownerDocument;
      const html = caption.outerHTML.replace(/<math.*?>(.*?)<\/math>/g, (match: string, _inner: string, offset: number, whole: string) => {
        const holder = owner?.createElement('div');
        if (holder) holder.innerHTML = match;
        const math = holder?.querySelector('math'), before = whole[offset - 1] || '', after = whole[offset + match.length] || '';
        return inlineMath(math ? latexOf(math, fromMathML) : '', before, after, offset === 0 || /\s/.test(before), offset + match.length === whole.length || /\s/.test(after));
      });
      text = `${tag} ${convert(html)}`.trim();
    }
    return `![${image.getAttribute('alt') || ''}](${bestImageSource(image)})\n\n${text}\n\n`;
  }});
  service.addRule('image', {filter: 'img', replacement(content, node) {
    if (!isElement(node)) return content;
    const source = bestImageSource(node), title = node.getAttribute('title') || '';
    return source ? `![${node.getAttribute('alt') || ''}](${source}${title ? ` "${title}"` : ''})` : '';
  }});
  service.addRule('embedToMarkdown', {
    filter: node => isElement(node) && /(?:youtube\.com|youtube-nocookie\.com|youtu\.be|twitter\.com|x\.com)/.test(node.getAttribute('src') ?? ''),
    replacement(content, node) {
      const source = isElement(node) ? node.getAttribute('src') ?? '' : '';
      const address = URL.parse(source.startsWith('//') ? `https:${source}` : source.includes('://') ? source : `https://${source}`);
      if (!address || !['https:', 'http:'].includes(address.protocol)) return content;
      const host = address.hostname.replace(/^www\./, ''), [, route, segment, item] = address.pathname.split('/');
      if (host === 'youtu.be' || host === 'youtube.com' || host === 'youtube-nocookie.com') {
        const id = route === 'watch' ? address.searchParams.get('v') : route === 'embed' ? segment : route;
        return id && /^[\w-]+$/.test(id) ? `\n![](https://www.youtube.com/watch?v=${id})\n` : content;
      }
      if ((host === 'x.com' || host === 'twitter.com') && route && segment === 'status' && item && /^\d+$/.test(item)) {
        return `\n![](https://x.com/${route}/status/${item})\n`;
      }
      if ((host === 'platform.twitter.com' || host === 'twitter.com') && route === 'embed' && segment === 'Tweet.html') {
        const id = address.searchParams.get('id');
        if (id && /^\d+$/.test(id)) return `\n![](https://x.com/i/status/${id})\n`;
      }
      return content;
    },
  });
  service.addRule('highlight', {filter: 'mark', replacement: content => `==${content}==`});
  service.addRule('strikethrough', {filter: node => ['DEL', 'S', 'STRIKE'].includes(node.nodeName), replacement: content => `~~${content}~~`});
  service.addRule('linkWithHeading', {
    filter: node => node.nodeName === 'A' && node.childNodes.length > 1 && Array.from(node.childNodes).some(child => HEADINGS.includes(child.nodeName)),
    replacement(content, node) {
      if (!isElement(node)) return content;
      const href = node.getAttribute('href'), title = node.getAttribute('title'), heading = node.querySelector('h1, h2, h3, h4, h5, h6');
      const headingText = heading ? convert(heading.outerHTML) : '';
      heading?.remove();
      return `${headingText}\n\n${convert(node.outerHTML)}\n\n${href ? `[View original](${href})${title ? ` "${title}"` : ''}` : ''}`;
    },
  });
  service.addRule('footnoteMark', {
    filter: node => node.nodeName === 'SUP' && isElement(node) && (node.getAttribute('id') ?? '').startsWith('fnref:'),
    replacement: (content, node) => `[^${(node as Element).getAttribute('id')!.replace('fnref:', '').split('-')[0]}]`,
  });
  service.addRule('footnotesList', {
    filter: node => node.nodeName === 'OL' && isElement(node.parentNode) && (node.parentNode as Element).getAttribute('id') === 'footnotes',
    replacement(content, node) {
      if (!isElement(node)) return content;
      const notes = Array.from(node.children).map(item => {
        const itemId = item.getAttribute('id');
        let id: string | undefined;
        if (itemId !== null) id = itemId.startsWith('fn:') ? itemId.replace('fn:', '') : itemId.split('/').pop()?.match(/cite_note-(.+)/)?.[1] ?? itemId;
        const mark = item.querySelector('sup');
        if (mark && mark.textContent?.trim() === id) mark.remove();
        return `[^${id?.toLowerCase()}]: ${convert(item.outerHTML).replace(/\s*↩︎$/, '').trim()}`;
      });
      return `\n\n${notes.join('\n\n')}\n\n`;
    },
  });
  service.addRule('removals', {filter: node => isElement(node) && (!!node.getAttribute('href')?.includes('#fnref') || hasClass(node, 'footnote-backref')), replacement: () => ''});
  service.addRule('textInTableCell', {filter: node => node.nodeType === 3 && node.parentNode?.nodeName === 'TD', replacement: content => content});
  service.addRule('fencedCode', {filter: node => node.nodeName === 'PRE', replacement(content, node) {
    const code = isElement(node) ? node.querySelector('code') : null;
    if (!code || !isElement(node)) return content;
    const language = code.getAttribute('data-lang') || code.getAttribute('data-language') || code.getAttribute('class')?.match(/language-(\w+)/)?.[1] || node.getAttribute('data-language') || '';
    return `\n\`\`\`${language}\n${(code.textContent || '').trim().replace(/`/g, '\\`')}\n\`\`\`\n`;
  }});
  service.addRule('math', {
    filter: node => node.nodeName.toLowerCase() === 'math' || ['mwe-math-element', 'mwe-math-fallback-image-inline', 'mwe-math-fallback-image-display'].some(name => hasClass(node, name)),
    replacement(content, node) {
      if (!isElement(node)) return content;
      const latex = latexOf(node, fromMathML), parent = node.parentNode as Element | null;
      const display = !node.closest('table') && (node.getAttribute('display') === 'block' || hasClass(node, 'mwe-math-fallback-image-display')
        || (hasClass(parent, 'mwe-math-element') && isElement(parent?.previousSibling) && parent!.previousSibling!.nodeName.toLowerCase() === 'p'));
      if (display) return `\n$$\n${latex}\n$$\n`;
      const before = node.previousSibling, after = node.nextSibling;
      return inlineMath(latex, isElement(before) ? before.textContent?.slice(-1) || '' : '', isElement(after) ? after.textContent?.[0] || '' : '',
        !before || (before.nodeType === 3 && before.textContent?.trim() === ''), !after || (after.nodeType === 3 && after.textContent?.trim() === ''));
    },
  });
  service.addRule('katex', {filter: node => hasClass(node, 'math') || hasClass(node, 'katex'), replacement(content, node) {
    if (!isElement(node)) return content;
    const latex = node.getAttribute('data-latex') || node.querySelector('.katex-mathml annotation[encoding="application/x-tex"]')?.textContent || node.textContent?.trim() || '';
    const inner = node.querySelector('.katex-mathml math');
    return hasClass(node, 'math-inline') || (inner && inner.getAttribute('display') !== 'block') ? `$${latex}$` : `\n$$\n${latex}\n$$\n`;
  }});
  service.addRule('callout', {filter: node => isElement(node) && !!node.getAttribute('data-callout') && hasClass(node, 'callout'), replacement(content, node) {
    if (!isElement(node)) return content;
    const type = node.getAttribute('data-callout') || 'note', fold = node.getAttribute('data-callout-fold'), mark = fold === '-' || fold === '+' ? fold : '';
    const title = node.querySelector('.callout-title-inner')?.textContent?.trim() || type.charAt(0).toUpperCase() + type.slice(1);
    node.querySelector('.callout-title')?.remove();
    const body = node.querySelector('.callout-content'), text = convert(body ? body.innerHTML : node.innerHTML);
    return `\n\n> [!${type}]${mark} ${title}\n${text.trim().split('\n').map(line => `> ${line}`).join('\n')}\n\n`;
  }});

  const input = html.replace(/<wbr\s*\/?>/gi, '');
  try {
    let markdown = convert(input);
    const title = markdown.match(/^# .+\n+/);
    if (title) markdown = markdown.slice(title[0].length);
    markdown = markdown.replace(/\n*(?<!!)\[]\([^)]+\)\n*/g, '').replace(/!(?=!\[|\[!\[)/g, '! ').replace(/\n{3,}/g, '\n\n');
    return markdown.trim();
  } catch {
    return `Partial conversion completed with errors. Original HTML:\n\n${input}`;
  }
}
